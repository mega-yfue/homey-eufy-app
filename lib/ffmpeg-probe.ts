/**
 * Does an `ffmpeg` child cost this app anything the watchdog can see?
 *
 * The snapshot budget turns on it. A worker thread shares the process's RSS, so the ~50 MB an
 * in-process capture peaks at is charged to the app and puts it past the forced stop
 * (`docs/investigations/in-process-decoders.md`). A child process has its own RSS. If the watchdog
 * reads only the app process, the capture's cost leaves the books entirely; if it reads the whole
 * cgroup, an `ffmpeg` decoding 1080p costs MORE than the WASM decoder it would replace and the idea
 * dies. Nothing in the platform's documentation says which.
 *
 * A binary is the only child shape available here: `process.execPath` names a path that is not on disk
 * and no `node` exists anywhere, so the decoder this app already has cannot move into a child. What CAN
 * run is a self-contained binary, from the app bundle or from `/userdata` — both measured.
 *
 * So this fetches a real `ffmpeg`, decodes a real 1080p H.265 keyframe with it, and then holds a
 * sustained decode open long enough to read the usage API by hand. Three things come out of one run:
 * whether the download-and-execute path works at all, what an `ffmpeg` snapshot actually costs in time
 * and bytes, and whether any of it appears in this app's own accounting.
 *
 * `stdio: "ignore"` is never used, here or anywhere in this app: this namespace has no `/dev/null`, so
 * libuv fails such a spawn with `ENOENT` against the command and it reads as a platform refusal.
 *
 * **Diagnostic, not a feature.** It runs only when the `ffmpegProbeSeconds` app setting holds a
 * positive number, which nothing sets by default, and it downloads tens of megabytes when it does.
 */

import { spawn } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, statSync } from "node:fs";
import { get } from "node:https";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createGunzip } from "node:zlib";
import { memory, type Memory } from "./memory.js";

/**
 * Where a static `ffmpeg` for this machine comes from, and why this build and not another.
 *
 * **It must be a musl/Alpine build.** The glibc-static builds `ffmpeg-static` publishes die on a Homey
 * before printing a version:
 *
 * ```
 * terminate called after throwing an instance of 'std::runtime_error'
 *   what():  random_device::random_device(const std::string&)
 * ```
 *
 * That is libstdc++'s `std::random_device` failing to open its entropy source. This namespace has no
 * `/dev/urandom` — the same absence as `/dev/null`, measured by `lib/child-probe.ts` — and a
 * glibc-linked binary opens the device where a musl-linked one uses the `getrandom` syscall. The
 * process execs fine and then throws in a static initializer, so this is a property of the BUILD, not
 * of whether the platform permits execution.
 *
 * `homebridge/ffmpeg-for-homebridge` publishes exactly such builds, and it is the one running in
 * production in the vendor's own Homey app (`--extra-version=homebridge-alpine-aarch64-static`).
 */
const FFMPEG_ASSET_BASE =
  "https://github.com/homebridge/ffmpeg-for-homebridge/releases/latest/download";

/** `process.arch` as that project names it in its asset files. */
const ASSET_ARCH: Record<string, string> = {
  arm64: "aarch64",
  x64: "x86_64",
  arm: "armv7l",
};

/** The member of the release tarball that is the binary. */
const TAR_MEMBER = "usr/local/bin/ffmpeg";

/** How long the sustained decode runs, if the setting does not say. Long enough to read the API twice. */
const DEFAULT_HOLD_SECONDS = 120;

/** How often the app samples its own accounting while the child is alive. */
const SAMPLE_MS = 10_000;

/** A reading, flattened to one line. */
function line(reading: Memory): string {
  const parts = [`heap ${reading.heapMb}`, `external ${reading.externalMb}`];
  if (reading.rssMb !== undefined) parts.push(`rss ${reading.rssMb}`);
  if (reading.containerMb !== undefined)
    parts.push(`container ${reading.containerMb}`);
  if (reading.limitMb !== undefined) parts.push(`limit ${reading.limitMb}`);
  return parts.join(", ") + " MB";
}

/** What one `ffmpeg` invocation answered. */
interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
  ms: number;
}

/**
 * Run a command to completion with pipes, capturing both streams.
 *
 * Never `stdio: "ignore"` — see the module note. `cwd` is set explicitly rather than inherited, since
 * libuv answers `ENOENT` for a cwd that does not resolve and that error is indistinguishable from a
 * missing command.
 */
function run(command: string, args: string[], timeoutMs: number): Promise<Run> {
  return new Promise((resolve) => {
    const started = Date.now();
    let stdout = "";
    let stderr = "";
    const child = spawn(command, args, { stdio: "pipe", cwd: "/" });
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    timer.unref();
    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < 4096) stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 8192) stderr += chunk.toString("utf8");
    });
    child.once("error", (err) => {
      clearTimeout(timer);
      resolve({
        code: null,
        stdout,
        stderr: String(err),
        ms: Date.now() - started,
      });
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, ms: Date.now() - started });
    });
  });
}

/**
 * Stream a `.tar.gz` from `url` and write the single member whose path ends with `member` to `destination`.
 *
 * A tar reader rather than a dependency: the release is a tarball, `node:zlib` gunzips it, and the
 * format is 512-byte headers carrying a name and an octal size — enough to find one file and copy it
 * without holding the archive in memory. Members are skipped by their size, so the wanted one is
 * written and the stream torn down as soon as it is complete.
 */
function extractTarMember(
  url: string,
  member: string,
  destination: string,
  redirectsLeft = 5,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = get(
      url,
      { headers: { "User-Agent": "homey-eufy-probe" } },
      (response) => {
        const location = response.headers.location;
        if (
          location &&
          [301, 302, 303, 307, 308].includes(response.statusCode ?? 0)
        ) {
          response.resume();
          if (redirectsLeft <= 0)
            return reject(new Error("too many redirects"));
          return resolve(
            extractTarMember(location, member, destination, redirectsLeft - 1),
          );
        }
        if (response.statusCode !== 200) {
          response.resume();
          return reject(new Error(`HTTP ${response.statusCode}`));
        }

        const file = createWriteStream(destination);
        const gunzip = createGunzip();
        let pending: Buffer = Buffer.alloc(0);
        let copying = 0;
        let skipping = 0;
        let done = false;

        const fail = (err: Error): void => {
          if (done) return;
          done = true;
          file.destroy();
          gunzip.destroy();
          response.destroy();
          reject(err);
        };

        gunzip.on("data", (chunk: Buffer) => {
          if (done) return;
          pending = pending.length
            ? Buffer.concat([pending, chunk])
            : Buffer.from(chunk);
          for (;;) {
            if (copying > 0) {
              const take = Math.min(copying, pending.length);
              if (!take) return;
              file.write(pending.subarray(0, take));
              pending = pending.subarray(take);
              copying -= take;
              if (copying === 0) {
                done = true;
                gunzip.destroy();
                response.destroy();
                file.end(() => resolve());
                return;
              }
              continue;
            }
            if (skipping > 0) {
              const drop = Math.min(skipping, pending.length);
              if (!drop) return;
              pending = pending.subarray(drop);
              skipping -= drop;
              continue;
            }
            if (pending.length < 512) return;
            const header = pending.subarray(0, 512);
            pending = pending.subarray(512);
            const name = header
              .subarray(0, 100)
              .toString("ascii")
              .replace(/\0.*$/, "");
            if (!name) continue; // the two zero blocks that end an archive
            const size = parseInt(
              header
                .subarray(124, 136)
                .toString("ascii")
                .replace(/\0.*$/, "")
                .trim() || "0",
              8,
            );
            const padded = size + ((512 - (size % 512)) % 512);
            if (name.endsWith(member)) {
              copying = size;
              skipping = padded - size;
            } else {
              skipping = padded;
            }
          }
        });
        gunzip.on("end", () => {
          if (!done) fail(new Error(`${member} not found in the archive`));
        });
        response.on("error", fail);
        gunzip.on("error", fail);
        file.on("error", fail);
        response.pipe(gunzip);
      },
    );
    request.on("error", reject);
  });
}

/** The keyframe this ships to decode — a copy of the spec fixture, since `test/` never reaches a Homey. */
function keyframePath(): string {
  return join(
    dirname(fileURLToPath(import.meta.url)),
    "..",
    "bin",
    "probe-keyframe.h265",
  );
}

/**
 * Fetch, decode, and hold — logging this app's own accounting throughout.
 *
 * Resolves once the sustained child has exited. Never throws: a diagnostic that takes the app down has
 * failed at the one thing it is for.
 */
export async function probeFfmpeg(
  log: (message: string) => void,
  options: { holdSeconds?: number; directory?: string } = {},
): Promise<void> {
  const holdSeconds = Math.max(
    5,
    Math.min(600, options.holdSeconds ?? DEFAULT_HOLD_SECONDS),
  );
  const arch = ASSET_ARCH[process.arch];
  // `/userdata` is the only directory an app can write, and — measured — one it can also execute from.
  // Injectable so a spec can drive the whole path somewhere else; nothing else overrides it.
  const directory = options.directory ?? "/userdata/bin";
  // Named for the BUILD, not just the architecture: a glibc build downloaded by an earlier revision
  // sits at the old name and cannot run here, and `existsSync` would happily reuse it forever.
  const binary = join(directory, `ffmpeg-alpine-${arch ?? process.arch}`);

  log(`[ffmpeg-probe] BEFORE  ${line(memory())}`);

  try {
    if (!existsSync(binary)) {
      mkdirSync(directory, { recursive: true });
      if (!arch) {
        log(`[ffmpeg-probe] no published build for ${process.arch}`);
        return;
      }
      const url = `${FFMPEG_ASSET_BASE}/ffmpeg-alpine-${arch}.tar.gz`;
      log(`[ffmpeg-probe] downloading ${url}`);
      const started = Date.now();
      await extractTarMember(url, TAR_MEMBER, binary);
      const { chmodSync } = await import("node:fs");
      chmodSync(binary, 0o755);
      log(
        `[ffmpeg-probe] wrote ${(statSync(binary).size / 1048576).toFixed(1)} MB ` +
          `in ${((Date.now() - started) / 1000).toFixed(1)}s to ${binary}`,
      );
    } else {
      log(`[ffmpeg-probe] using the binary already at ${binary}`);
    }
  } catch (err) {
    log(
      `[ffmpeg-probe] download failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return;
  }

  const version = await run(binary, ["-version"], 15_000);
  if (version.code !== 0) {
    log(
      `[ffmpeg-probe] the binary does not run: code ${version.code} ${version.stderr.slice(0, 200)}`,
    );
    return;
  }
  log(`[ffmpeg-probe] ${version.stdout.split("\n")[0] ?? "(no version line)"}`);
  log(`[ffmpeg-probe] after download+version  ${line(memory())}`);

  // The real question for a snapshot: one 1080p H.265 keyframe in, one JPEG out.
  const still = join(directory, "probe-still.jpg");
  const decode = await run(
    binary,
    [
      "-y",
      "-loglevel",
      "error",
      "-f",
      "hevc",
      "-i",
      keyframePath(),
      "-frames:v",
      "1",
      "-vf",
      "scale=960:-2",
      "-q:v",
      "3",
      still,
    ],
    60_000,
  );
  log(
    decode.code === 0 && existsSync(still)
      ? `[ffmpeg-probe] decoded a 1080p H.265 keyframe to ${(statSync(still).size / 1024).toFixed(0)} KB in ${decode.ms} ms`
      : `[ffmpeg-probe] decode failed: code ${decode.code} ${decode.stderr.slice(0, 300)}`,
  );
  log(`[ffmpeg-probe] after one decode  ${line(memory())}`);

  // A single decode is far too quick to read the usage API against — 75 ms — so hold a sustained
  // 1080p pipeline open instead. What this stage measures is whether a CHILD's working set appears in
  // this app's accounting, which any 1080p pipeline exercises; the snapshot's own cost is the decode
  // above, on the real keyframe.
  log(
    `[ffmpeg-probe] holding a sustained 1080p pipeline open for ${holdSeconds}s — ` +
      "READ `homey api apps get-app-usage --id com.eufy --json` NOW",
  );
  const sampler = setInterval(
    () => log(`[ffmpeg-probe] DURING  ${line(memory())}`),
    SAMPLE_MS,
  );
  sampler.unref();
  const sustained = await run(
    binary,
    [
      "-loglevel",
      "error",
      // A synthetic source rather than the keyframe on a loop: `-stream_loop` cannot seek a raw
      // Annex-B stream and exits immediately. What this stage needs is a child holding a real working
      // set for long enough to read the usage API against, which any 1080p pipeline provides — the
      // decode cost itself is already measured above, on the real thing. `-re` paces the input at its
      // own frame rate, so the run lasts the time asked for instead of finishing as fast as the CPU
      // allows.
      "-re",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=1920x1080:rate=25",
      "-t",
      String(holdSeconds),
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-f",
      "null",
      "-",
    ],
    (holdSeconds + 30) * 1000,
  );
  clearInterval(sampler);
  log(
    `[ffmpeg-probe] sustained run ended: code ${sustained.code} after ${sustained.ms} ms`,
  );
  log(
    `[ffmpeg-probe] AFTER   ${line(memory())} — read the usage API once more`,
  );
}
