/**
 * Does this platform charge an app for a CHILD PROCESS's memory?
 *
 * The whole snapshot budget turns on it. A worker thread shares the process's RSS, so the ~50 MB a
 * capture peaks at is charged to the app and puts it past the forced stop (see
 * `docs/investigations/in-process-decoders.md`). A forked child has its own RSS. If the watchdog reads
 * only the app process, moving the decode into a short-lived child takes that cost off the books
 * entirely rather than shaving it — and if it reads the whole cgroup, nothing is gained and the idea
 * is dead. Nothing in the platform's documentation says which, so this measures it.
 *
 * The method is a child that dirties a known number of megabytes and holds them, while the app logs
 * what its own accounting says before, during and after. Zero-filled pages are touched pages, so the
 * allocation is resident rather than merely reserved.
 *
 * Read the verdict two ways, and prefer the second:
 *   - `containerMb` in the logged readings, which is this process's cgroup;
 *   - `homey api apps get-app-usage --id com.eufy --json` from outside, which is the number the
 *     watchdog acts on.
 * If either rises by roughly the probe's size, children are charged.
 *
 * **Diagnostic, not a feature.** It runs only when the `childProbeMb` app setting holds a positive
 * number, which nothing sets by default; the Diagnostics field on the settings page is how it is set,
 * because Homey's `env.json` never reaches `process.env` and a settings key is therefore the only gate
 * available. The size is clamped small enough to stay under the warning threshold at the app's
 * measured idle, because a probe that answers the question by getting the app killed has answered it
 * expensively.
 */

import { spawn } from "node:child_process";
import { memory, type Memory } from "./memory.js";

/** The largest probe this will run, in MB. Above this the probe itself risks the forced stop. */
const MAX_MB = 30;

/** How a probe is paced. Both have defaults suited to reading the usage API by hand. */
export interface ProbeTiming {
  /** How long the child holds its allocation. Long enough to run the usage command and read it. */
  holdMs?: number;
  /** How long to wait for the accounting to catch up before taking a reading. */
  settleMs?: number;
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
 * Fork a child holding `mb` megabytes, and log this app's own accounting around it.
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

  // `-e` rather than a script file: the probe must not add a file to what the app ships, and the
  // child's whole job is one allocation it holds until it is told to stop.
  const child = spawn(
    process.execPath,
    [
      "-e",
      `const b=Buffer.alloc(${size}*1024*1024,1);setTimeout(()=>{console.log(b.length);},${holdMs});`,
    ],
    { stdio: "ignore" },
  );

  await new Promise<void>((resolve) => {
    child.once("error", (err) => {
      log(
        `[child-probe] the platform refused to spawn a child: ${err.message}`,
      );
      resolve();
    });
    child.once("spawn", () => {
      log(
        `[child-probe] child pid ${child.pid} is holding ${size} MB for ${Math.round(holdMs / 1000)}s — ` +
          `READ \`homey api apps get-app-usage --id com.eufy --json\` NOW`,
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
