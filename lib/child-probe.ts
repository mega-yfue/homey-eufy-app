/**
 * What this platform will let an app execute, and whether it is charged for it.
 *
 * The whole snapshot budget turns on the second question. A worker thread shares the process's RSS, so
 * the ~50 MB a capture peaks at is charged to the app and puts it past the forced stop (see
 * `docs/investigations/in-process-decoders.md`). A forked child has its own RSS. If the watchdog reads
 * only the app process, moving the decode into a short-lived child takes that cost off the books
 * entirely rather than shaving it — and if it reads the whole cgroup, nothing is gained.
 *
 * The first question turned out to come first. `spawn(process.execPath)` answers **ENOENT** here:
 * Node reports its own binary at a path that does not resolve from inside the app's mount namespace,
 * so "can an app spawn Node" is not the same question as "can an app spawn anything", and neither had
 * been asked separately. Hence the survey below: several candidates, each reported with the errno it
 * actually produced, because ENOENT (no such path) and EACCES (there, and refused) point at completely
 * different conclusions. Only if something runs does the memory hold follow.
 *
 * What the survey settles, whatever it says:
 *   - **nothing runs** → children are out, and the in-process worker is the only shape there is.
 *   - **a shell runs but Node does not** → a child must be a bundled binary, which is the one argument
 *     for shipping `ffmpeg` that `docs/plan/04-media.md` does not already dismiss.
 *   - **Node runs** → the decoder this app already has can move into a child, and the hold measures
 *     whether that is free.
 *
 * The `/userdata` candidate is deliberate. `AGENTS.md` records a Homey Pro refusing `execve` for a
 * binary downloaded there, which is consistent with that volume being mounted `noexec` — a different
 * claim from "an app cannot execute", and one that has never been separated from it.
 *
 * **Diagnostic, not a feature.** It runs only when the `childProbeMb` app setting holds a positive
 * number, which nothing sets by default; the Diagnostics field on the settings page is how it is set,
 * because Homey's `env.json` never reaches `process.env` and a settings key is therefore the only gate
 * available. The size is clamped small enough to stay under the warning threshold at the app's measured
 * idle, because a probe that answers the question by getting the app killed has answered it expensively.
 */

import { spawn } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { memory, type Memory } from "./memory.js";

/** The largest probe this will run, in MB. Above this the probe itself risks the forced stop. */
const MAX_MB = 30;

/** How long a survey candidate may take to say whether it started. */
const SURVEY_TIMEOUT_MS = 4_000;

/** How a probe is paced. Both have defaults suited to reading the usage API by hand. */
export interface ProbeTiming {
  /** How long the child holds its allocation. Long enough to run the usage command and read it. */
  holdMs?: number;
  /** How long to wait for the accounting to catch up before taking a reading. */
  settleMs?: number;
}

/** One thing the probe tried to run, and what happened. */
export interface SpawnOutcome {
  what: string;
  command: string;
  /** Whether the path is visible to this process at all — an ENOENT means something different if not. */
  onDisk: boolean;
  /** `ok`, or the errno the platform answered with. */
  result: string;
}

/** A reading, flattened to one line. */
function line(reading: Memory): string {
  const parts = [`heap ${reading.heapMb}`, `external ${reading.externalMb}`];
  if (reading.rssMb !== undefined) parts.push(`rss ${reading.rssMb}`);
  if (reading.containerMb !== undefined)
    parts.push(`container ${reading.containerMb}`);
  if (reading.limitMb !== undefined) parts.push(`limit ${reading.limitMb}`);
  return parts.join(", ") + " MB";
}

/**
 * Run one candidate to completion and answer what the platform said.
 *
 * A candidate that starts and exits 0 is `ok`; anything else is reported as the errno or exit status,
 * never as a boolean, because the distinction between "no such path" and "there, and refused" is the
 * entire point of running a survey rather than a single attempt.
 */
function attempt(
  command: string,
  args: string[],
  options: { stdio: "ignore" | "pipe" | "inherit"; cwd?: string } = {
    stdio: "pipe",
  },
): Promise<string> {
  return new Promise((resolve) => {
    let done = false;
    const settle = (result: string): void => {
      if (done) return;
      done = true;
      resolve(result);
    };
    let child;
    try {
      child = spawn(command, args, {
        stdio: options.stdio,
        ...(options.cwd ? { cwd: options.cwd } : {}),
      });
    } catch (err) {
      return settle(
        `threw ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      settle("timed out");
    }, SURVEY_TIMEOUT_MS);
    timer.unref();
    child.once("error", (err: NodeJS.ErrnoException) =>
      settle(err.code ?? err.message),
    );
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      settle(code === 0 ? "ok" : `exit ${code ?? signal}`);
    });
  });
}

/**
 * The static test binaries this ships, by architecture.
 *
 * 129 and 132 bytes of hand-assembled ELF that do nothing but `exit(0)`. Static and interpreter-free
 * on purpose: every scripted candidate in the survey fails with ENOENT on its shebang, because the
 * namespace holds no shell to be one — so a script proves nothing about whether execution is permitted,
 * and only a binary that needs no interpreter can separate "nothing to run" from "not allowed to run".
 * The x86-64 build is exercised on the machine that generates it, so a failure on another architecture
 * is the platform's answer rather than a malformed file.
 */
function execProbeBinary(): string | undefined {
  const name = `exec-probe-${process.arch === "arm64" ? "arm64" : "x64"}`;
  const here = dirname(fileURLToPath(import.meta.url));
  for (const candidate of [
    join(here, "..", "bin", name),
    join(process.cwd(), "bin", name),
  ]) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Copy a file into `/userdata` and mark it executable, answering where it landed.
 *
 * `/userdata` is the only directory an app can write, and whether what lands there may then run is the
 * narrower claim behind "no ffmpeg here" — distinct from whether the app's own bundle is executable.
 */
function intoUserdata(source: string, name: string): string | undefined {
  try {
    const path = join("/userdata", name);
    copyFileSync(source, path);
    chmodSync(path, 0o755);
    return path;
  } catch {
    return undefined;
  }
}

/**
 * Write a shell script into `/userdata` and mark it executable.
 *
 * Answers whether the app's writable volume is mounted `noexec`, which is the narrower claim behind
 * "no ffmpeg here". Returns the path, or undefined if it could not even be written.
 */
function userdataScript(): string | undefined {
  try {
    const path = join("/userdata", "exec-probe.sh");
    writeFileSync(path, "#!/bin/sh\nexit 0\n");
    chmodSync(path, 0o755);
    return path;
  } catch {
    return undefined;
  }
}

/**
 * What this app is able to execute, in the order the answers matter.
 *
 * Node first because it is what a decode would run; a shell next because it separates "cannot spawn
 * Node" from "cannot spawn"; `/userdata` last because it is the `noexec` question rather than the
 * capability one.
 */
async function survey(log: (message: string) => void): Promise<SpawnOutcome[]> {
  const script = userdataScript();
  const binary = execProbeBinary();
  const copied = binary ? intoUserdata(binary, "exec-probe.bin") : undefined;
  const candidates: { what: string; command: string; args: string[] }[] = [
    { what: "node (execPath)", command: process.execPath, args: ["-e", ""] },
    { what: "node (PATH)", command: "node", args: ["-e", ""] },
    { what: "node (/usr/bin)", command: "/usr/bin/node", args: ["-e", ""] },
    {
      what: "node (/usr/local/bin)",
      command: "/usr/local/bin/node",
      args: ["-e", ""],
    },
    { what: "sh", command: "/bin/sh", args: ["-c", "exit 0"] },
    { what: "sh (PATH)", command: "sh", args: ["-c", "exit 0"] },
    { what: "busybox", command: "/bin/busybox", args: ["true"] },
    ...(script
      ? [{ what: "/userdata script", command: script, args: [] }]
      : []),
    ...(binary ? [{ what: "bundled binary", command: binary, args: [] }] : []),
    ...(copied
      ? [{ what: "/userdata binary", command: copied, args: [] }]
      : []),
  ];

  log(
    `[child-probe] ${process.platform}/${process.arch}, node ${process.versions.node}`,
  );
  // libuv opens /dev/null for every `stdio: "ignore"` descriptor, and answers ENOENT when `cwd` does
  // not exist. Either makes EVERY spawn fail with ENOENT no matter what is being run, so these three
  // decide whether an ENOENT is about the target at all.
  log(
    `[child-probe] cwd ${process.cwd()} (on disk: ${existsSync(process.cwd())}), ` +
      `/dev/null ${existsSync("/dev/null")}, / ${existsSync("/")}`,
  );
  log(
    `[child-probe] execPath ${process.execPath} (on disk: ${existsSync(process.execPath)})`,
  );
  if (!binary)
    log("[child-probe] no static test binary shipped for this architecture");
  log(`[child-probe] PATH ${process.env.PATH ?? "(unset)"}`);
  if (!script) log("[child-probe] /userdata is not writable from here");

  const outcomes: SpawnOutcome[] = [];
  for (const candidate of candidates) {
    const result = await attempt(candidate.command, candidate.args);
    const outcome = {
      what: candidate.what,
      command: candidate.command,
      onDisk: existsSync(candidate.command),
      result,
    };
    outcomes.push(outcome);
    log(
      `[child-probe]   ${outcome.what.padEnd(22)} ${outcome.result.padEnd(12)} ` +
        `(${outcome.command}${outcome.onDisk ? "" : ", not on disk"})`,
    );
  }

  // A file that exists and still answers ENOENT is either a platform refusing to execute it, or a
  // spawn whose ENOENT was never about the target: `stdio: "ignore"` needs /dev/null and an inherited
  // cwd needs to exist. Re-run what is on disk under each combination rather than guess which.
  const onDisk = candidates.filter((c) => existsSync(c.command));
  if (onDisk.length) {
    log(
      "[child-probe] re-trying what is on disk under each stdio/cwd combination:",
    );
    for (const candidate of onDisk) {
      for (const variant of [
        {
          label: 'stdio "pipe", cwd /',
          options: { stdio: "pipe" as const, cwd: "/" },
        },
        { label: 'stdio "inherit"', options: { stdio: "inherit" as const } },
        { label: 'stdio "ignore"', options: { stdio: "ignore" as const } },
      ]) {
        const result = await attempt(
          candidate.command,
          candidate.args,
          variant.options,
        );
        outcomes.push({
          what: `${candidate.what} [${variant.label}]`,
          command: candidate.command,
          onDisk: true,
          result,
        });
        log(
          `[child-probe]   ${candidate.what.padEnd(18)} ${variant.label.padEnd(20)} ${result}`,
        );
      }
    }
  }
  return outcomes;
}

/**
 * Survey what runs, then — if a Node does — hold `mb` megabytes in a child and log the accounting
 * around it.
 *
 * Resolves once the child has exited and the final reading is logged. Never throws: a probe that takes
 * the app down has failed at the one thing it is for.
 */
export async function probeChildAccounting(
  mb: number,
  log: (message: string) => void,
  timing: ProbeTiming = {},
): Promise<void> {
  const holdMs = timing.holdMs ?? 120_000;
  const settleMs = timing.settleMs ?? 3_000;
  const size = Math.max(1, Math.min(MAX_MB, Math.round(mb)));

  log(`[child-probe] BEFORE  ${line(memory())}`);
  const outcomes = await survey(log);

  const runnableNode = outcomes.find(
    (o) => o.what.startsWith("node") && o.result === "ok",
  );
  if (!runnableNode) {
    const binaryRan = outcomes.find(
      (o) => o.what.endsWith("binary") && o.result === "ok",
    );
    log(
      binaryRan
        ? `[child-probe] no Node runs here, but a static binary does (${binaryRan.what}) — a child ` +
            "would have to be a shipped binary, which is the one case for ffmpeg docs/plan/04-media.md does not dismiss"
        : "[child-probe] nothing runs here, not even a 129-byte static binary — children are out, and " +
            "the in-process worker is the only shape there is",
    );
    return;
  }

  // `-e` rather than a script file: the probe must not add a file to what the app ships, and the
  // child's whole job is one allocation it holds until it is told to stop.
  const child = spawn(
    runnableNode.command,
    [
      "-e",
      `const b=Buffer.alloc(${size}*1024*1024,1);setTimeout(()=>{console.log(b.length);},${holdMs});`,
    ],
    { stdio: "pipe", cwd: "/" },
  );

  await new Promise<void>((resolve) => {
    child.once("error", (err) => {
      log(`[child-probe] the hold could not start: ${err.message}`);
      resolve();
    });
    child.once("spawn", () => {
      log(
        `[child-probe] child pid ${child.pid} (${runnableNode.command}) is holding ${size} MB ` +
          `for ${Math.round(holdMs / 1000)}s — READ \`homey api apps get-app-usage --id com.eufy --json\` NOW`,
      );
      setTimeout(
        () => log(`[child-probe] DURING  ${line(memory())}`),
        settleMs,
      ).unref();
      resolve();
    });
  });

  await new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    child.once("exit", () => resolve());
    // A child that outlives its welcome is worse than no measurement.
    setTimeout(() => {
      child.kill("SIGKILL");
      resolve();
    }, holdMs + 5_000).unref();
  });

  await new Promise((resolve) => setTimeout(resolve, settleMs));
  log(`[child-probe] AFTER   ${line(memory())} — read the usage API once more`);
}
