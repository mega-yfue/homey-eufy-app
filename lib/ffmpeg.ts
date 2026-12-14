/**
 * `ffmpeg`, downloaded on demand, for decoding a keyframe in a process that is not this one.
 *
 * A snapshot decoded in-process costs this app ~50 MB while it runs and does not fit under a Homey
 * Pro's forced stop (`docs/investigations/in-process-decoders.md`). Measured on that hardware, **a
 * child process's memory is not charged to the app at all**: a 1080p pipeline held open for two
 * minutes left the app's own heap flat at 29 MB and its RSS within noise of idle. So the decode moves
 * out of the app entirely, and what crosses back is a ~29 KB JPEG.
 *
 * A binary is the only child shape available. `process.execPath` names a path that is not on disk and
 * no `node` exists anywhere on the filesystem, so nothing can be forked; a self-contained binary runs,
 * from the app bundle or from `/userdata`, both measured.
 *
 * **Downloaded rather than bundled.** A Homey Pro needs one build and a self-hosted install may need
 * another, and shipping every architecture to every install costs tens of megabytes for a file most of
 * them will not run. `/userdata` is writable and — measured, against an older claim in this repo that
 * said otherwise — executable, so the binary is fetched once and cached there.
 *
 * **The build must be musl.** A glibc-linked static `ffmpeg` dies here before printing its version:
 * `std::random_device` cannot open its entropy source, because this namespace has no `/dev/urandom`.
 * A musl-linked build uses the `getrandom` syscall instead. `homebridge/ffmpeg-for-homebridge`
 * publishes Alpine builds and is what the vendor's own Homey app runs.
 *
 * **Never `stdio: "ignore"`.** There is no `/dev/null` either, so libuv fails such a spawn with
 * `ENOENT` against the command — indistinguishable from a missing binary, and the thing that sent two
 * earlier investigations to the wrong conclusion.
 *
 * Everything here answers `undefined` rather than throwing when `ffmpeg` cannot be had: a host with no
 * network, no published build for its architecture, or no permission to spawn is a host that falls
 * back to the in-process decoder, not one that fails a snapshot.
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, createReadStream, createWriteStream, existsSync, mkdirSync, renameSync } from "node:fs";
import { get } from "node:https";
import { join } from "node:path";
import { createGunzip } from "node:zlib";
import type { Still } from "./still.js";

/**
 * Where the Alpine builds live. PINNED, with {@link ASSET_SHA256} beside it: this file is fetched and
 * then EXECUTED, so it has to be the one that was looked at. Move the tag and the hashes together.
 */
const ASSET_BASE =
  "https://github.com/homebridge/ffmpeg-for-homebridge/releases/download/v2.2.2";

/** sha256 of {@link TAR_MEMBER} — the binary itself, not the archive — per asset name. */
const ASSET_SHA256: Record<string, string> = {
  aarch64: "4528316b3cedc02547437738a6014a4447008902430c12c52ec114300179be06",
  x86_64: "e41070944d1ee89838aee073964c0a8cfc08631b73da08424fe27b6300fba353",
  arm32v7: "0fe86283b3ab1b8fd228dbf7ce7960aaea58363ff31e8a4c667605387aeb8fdf",
};

/**
 * `process.arch` as that project names it in its asset files. Every one is a statically linked
 * executable, so it runs on a glibc and a musl host alike.
 */
const ASSET_ARCH: Record<string, string> = {
  arm64: "aarch64",
  x64: "x86_64",
  arm: "arm32v7",
};

/** The member of the release tarball that is the binary. */
const TAR_MEMBER = "usr/local/bin/ffmpeg";

/** The only directory an app can write, and — measured — one it can execute from. */
const CACHE_DIR = "/userdata/bin";

/** How long one decode may take before it is abandoned. A 1080p keyframe measured 201 ms on a Pro. */
const DECODE_TIMEOUT_MS = 20_000;

/**
 * Bounds on an RTSP grab. It runs on the path a person is waiting on, so it fails fast rather than
 * trying hard: a station that is serving answers in well under a second, and one that is not is not
 * worth waiting for when a P2P capture is the fallback.
 */
const GRAB_TIMEOUT_MS = 8_000;

/** How long the download may take before it is abandoned. 57 MB measured 6.7 s on a Pro. */
const DOWNLOAD_TIMEOUT_MS = 180_000;

/** Somewhere to send progress. Defaults to silence, since this module has no opinion about logging. */
export type Log = (message: string) => void;

/** What one invocation answered. */
interface Run {
  code: number | null;
  stdout: Buffer;
  stderr: string;
}

/**
 * Run the binary, writing `input` to its stdin and collecting stdout.
 *
 * Pipes, always — see the module note on `/dev/null`. `cwd` is set explicitly because libuv answers
 * `ENOENT` for a cwd that does not resolve, which is indistinguishable from a missing command.
 */
function run(
  command: string,
  args: string[],
  input: Buffer | undefined,
  timeoutMs: number,
): Promise<Run> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let stderr = "";
    let child;
    try {
      child = spawn(command, args, { stdio: "pipe", cwd: "/" });
    } catch (err) {
      return resolve({
        code: null,
        stdout: Buffer.alloc(0),
        stderr: String(err),
      });
    }
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    timer.unref();
    child.stdout?.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 4096) stderr += chunk.toString("utf8");
    });
    // A binary that exits before reading its input makes stdin error rather than the process fail;
    // that is the exit code's story to tell, not an exception's.
    child.stdin?.on("error", () => {});
    child.once("error", (err) => {
      clearTimeout(timer);
      resolve({ code: null, stdout: Buffer.alloc(0), stderr: String(err) });
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: Buffer.concat(chunks), stderr });
    });
    if (input) child.stdin?.end(input);
    else child.stdin?.end();
  });
}

/**
 * Stream a `.tar.gz` and write the member whose path ends with `member` to `destination`.
 *
 * A tar reader rather than a dependency: the release is a tarball, `node:zlib` gunzips it, and the
 * format is 512-byte headers carrying a name and an octal size — enough to find one file and copy it
 * without holding the archive in memory.
 */
export function extractTarMember(
  url: string,
  member: string,
  destination: string,
  redirectsLeft = 5,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = get(
      url,
      { headers: { "User-Agent": "homey-eufy" } },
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
            if (!name) continue; // the zero blocks that end an archive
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
    request.setTimeout(DOWNLOAD_TIMEOUT_MS, () =>
      request.destroy(new Error("download timed out")),
    );
    request.on("error", reject);
  });
}

/**
 * Settled once per process: the resolution is the same every time, and downloading twice is not free.
 * A download that FAILED is forgotten, so the next snapshot asks again rather than a network that was
 * down once costing every snapshot until the app restarts.
 */
let resolved: Promise<string | undefined> | undefined;

/**
 * The path to a working `ffmpeg`, fetching one if this host has none yet.
 *
 * Answers `undefined` on any host that cannot have it — an architecture with no published build, no
 * network, or a binary that will not run — which the caller reads as "use the in-process decoder".
 * Proven by running it, not by its presence on disk: a build for the wrong libc leaves a file that
 * exists and cannot execute. The download lands under a `.part` name and is renamed once whole, so
 * an interrupted one is fetched again rather than found on disk and trusted as the binary.
 */
export function resolveFfmpeg(
  log: Log = () => {},
): Promise<string | undefined> {
  return (resolved ??= (async () => {
    const arch = ASSET_ARCH[process.arch];
    if (!arch) {
      log(`[ffmpeg] no published build for ${process.arch}`);
      return undefined;
    }
    const binary = join(CACHE_DIR, `ffmpeg-alpine-${arch}`);

    if (!existsSync(binary)) {
      const url = `${ASSET_BASE}/ffmpeg-alpine-${arch}.tar.gz`;
      try {
        mkdirSync(CACHE_DIR, { recursive: true });
        const started = Date.now();
        await extractTarMember(url, TAR_MEMBER, `${binary}.part`);
        // Streamed, not read whole: the binary is ~57 MB on a host that counts every one.
        const hash = createHash("sha256");
        for await (const chunk of createReadStream(`${binary}.part`)) hash.update(chunk as Buffer);
        if (hash.digest("hex") !== ASSET_SHA256[arch]) throw new Error("checksum mismatch — not running it");
        chmodSync(`${binary}.part`, 0o755);
        renameSync(`${binary}.part`, binary);
        log(
          `[ffmpeg] downloaded in ${((Date.now() - started) / 1000).toFixed(1)}s to ${binary}`,
        );
      } catch (err) {
        log(
          `[ffmpeg] download failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        resolved = undefined;
        return undefined;
      }
    }

    const version = await run(binary, ["-version"], undefined, 15_000);
    if (version.code !== 0) {
      log(
        `[ffmpeg] ${binary} will not run here: ${version.stderr.split("\n")[0] ?? version.code}`,
      );
      return undefined;
    }
    log(`[ffmpeg] ${version.stdout.toString("utf8").split("\n")[0] ?? ""}`);
    return binary;
  })());
}

/**
 * Pin the resolution instead of discovering it. Tests only.
 *
 * `undefined` asserts that this host has no `ffmpeg`, which is what a spec wants when it is exercising
 * the in-process fallback; a path drives the real binary. Call with no argument to let the next caller
 * resolve normally again.
 */
export function useFfmpeg(...pinned: [] | [string | undefined]): void {
  resolved = pinned.length ? Promise.resolve(pinned[0]) : undefined;
}

/**
 * The geometry a JPEG declares, read from its own SOF marker.
 *
 * The encoder is told a width and left to derive the height, so the answer is not known until the
 * bytes come back. Reading it from the file is exact, where recomputing it here would be a second
 * implementation of `ffmpeg`'s rounding.
 */
export function jpegSize(jpeg: Buffer): { width: number; height: number } | undefined {
  for (let at = 2; at + 9 < jpeg.length; ) {
    if (jpeg[at] !== 0xff) return undefined;
    const marker = jpeg[at + 1]!;
    const length = (jpeg[at + 2]! << 8) | jpeg[at + 3]!;
    // SOF0/1/2/3 — the baseline and progressive frame headers, which carry the geometry.
    if (marker >= 0xc0 && marker <= 0xc3) {
      return {
        height: (jpeg[at + 5]! << 8) | jpeg[at + 6]!,
        width: (jpeg[at + 7]! << 8) | jpeg[at + 8]!,
      };
    }
    at += 2 + length;
  }
  return undefined;
}

/**
 * Pull one frame from an RTSP URL and answer it as a JPEG, in a child process.
 *
 * The cheap capture, and cheap in the way that matters here: the frames never enter this process at
 * all, so unlike a P2P capture it opens no live pull and moves this app's memory by nothing. It also
 * wakes no camera — a station already serving the stream serves this too.
 *
 * Only worth calling against a URL something has just confirmed is serving. `ffmpeg` connecting to a
 * dead endpoint sits in its own retry logic until the timeout, which is the one way this path is
 * SLOWER than the P2P one it exists to avoid.
 *
 * TCP interleaving rather than UDP: the default RTP-over-UDP negotiation adds a round trip and can
 * lose the keyframe on a busy LAN, and the whole point of this is to be quick. Nothing else is passed
 * — no socket-timeout option, since the binary is fetched at runtime rather than pinned to a build and
 * the spelling of that one has moved between versions; {@link GRAB_TIMEOUT_MS} bounds the child
 * itself, which works whatever `ffmpeg` this host ended up with.
 */
export async function grabStill(
  binary: string,
  url: string,
  maxWidth: number,
  log: Log = () => {},
): Promise<Still | undefined> {
  const result = await run(
    binary,
    [
      "-loglevel",
      "error",
      "-rtsp_transport",
      "tcp",
      "-i",
      url,
      "-frames:v",
      "1",
      "-vf",
      `scale='min(iw,${maxWidth})':-2`,
      "-q:v",
      "3",
      "-f",
      "mjpeg",
      "pipe:1",
    ],
    undefined,
    GRAB_TIMEOUT_MS,
  );
  const still = stillFrom(result.stdout, result.code);
  // Say WHY, or this path fails into the P2P fallback and looks like it simply was not taken. The
  // binary is fetched at runtime and not pinned to a build, so an option this version does not accept
  // is a real way for the whole route to go quietly missing.
  if (!still && result.stderr.trim())
    log(`[ffmpeg] the RTSP grab failed: ${result.stderr.trim().split("\n")[0]}`);
  return still;
}

/**
 * Decode one Annex-B access unit to a JPEG, in a child process.
 *
 * Both directions are pipes, so nothing touches the disk and the app holds kilobytes at each end. The
 * access unit goes in on stdin; a JPEG comes back on stdout, or `undefined` when the unit completed no
 * picture — which is a normal answer on a cold stream, not a failure.
 */
export async function decodeStill(
  binary: string,
  accessUnit: Buffer,
  maxWidth: number,
  codec: "h264" | "h265",
): Promise<Still | undefined> {
  const result = await run(
    binary,
    [
      "-loglevel",
      "error",
      // The raw Annex-B demuxer for the codec in hand. `ffmpeg` decodes every profile of both — the
      // High-with-CABAC streams the in-process decoders refuse included — so nothing is gated here.
      "-f",
      codec === "h265" ? "hevc" : "h264",
      "-i",
      "pipe:0",
      "-frames:v",
      "1",
      // `-2` keeps the aspect ratio and rounds the height to an even number, which the encoder needs;
      // `min(iw,N)` leaves anything already smaller alone rather than scaling it up.
      "-vf",
      `scale='min(iw,${maxWidth})':-2`,
      "-q:v",
      "3",
      "-f",
      "mjpeg",
      "pipe:1",
    ],
    accessUnit,
    DECODE_TIMEOUT_MS,
  );

  return stillFrom(result.stdout, result.code);
}

/**
 * A JPEG and its geometry, or `undefined` — which is a normal answer, not a failure.
 *
 * The SOI marker is checked rather than trusted: a non-zero exit can still have written something,
 * and an `ffmpeg` that printed an error onto stdout must not be cached as a picture.
 */
function stillFrom(stdout: Buffer, code: number | null): Still | undefined {
  if (code !== 0 || stdout.length < 4) return undefined;
  if (stdout[0] !== 0xff || stdout[1] !== 0xd8) return undefined;
  const size = jpegSize(stdout);
  return size ? { jpeg: stdout, ...size } : undefined;
}
