/**
 * Finding an `ffmpeg` this host can actually run — self-hosted only, and only for snapshots.
 *
 * This file used to be ten times this size: two bundled static builds for the Homey Pro SKUs (88 MB
 * of the app) and a download-and-cache pipeline behind them. All of it was built on the assumption
 * that Homey Pro can execute a binary, and that assumption is now MEASURED false: `execve` answers
 * ENOENT for a byte-perfect static build with no interpreter to be missing, and Node spawning its
 * own `process.execPath` — which exists and is the right architecture by construction — fails the
 * same way. The platform does not exec, so no ffmpeg of any architecture will ever run there, and
 * shipping 88 MB against that fact was dead weight. Live video needs no ffmpeg at all (raw NALUs are
 * muxed in-process, lib/live-mux.ts), and in-process snapshots need none either (lib/snapshot.ts).
 *
 * What remains is the one honest case: a **self-hosted** Homey, where the user owns the box and
 * `ffmpeg` is a package away. There, a binary enables the RTSP frame-grab snapshot for streams the
 * in-process decoder refuses. Resolution is: the path the user set, else `ffmpeg` on `PATH` — each
 * proved by running `-version`, because the failure that matters is not "missing" but "present and
 * not runnable here".
 */

import { spawnSync } from 'node:child_process';
import { accessSync, constants } from 'node:fs';

/** What the resolver needs of its host. */
export interface FfmpegHost {
  log(...args: unknown[]): void;
  error(...args: unknown[]): void;
  /** An explicit path the user set, which wins over everything. */
  override?: string;
  /** Homey Cloud runs the app in Athom's sandbox: nothing is spawned, so nothing is probed. */
  cloud?: boolean;
  /**
   * How a candidate is proved to run. Injectable so the preference order can be tested without
   * depending on whether the machine running the tests happens to have ffmpeg.
   */
  probe?: (binary: string) => boolean;
}

export class FfmpegResolver {
  constructor(private readonly deps: FfmpegHost) {}

  /**
   * A binary this host can run, or `undefined` — which most hosts are, and which costs nothing:
   * every media path works without one, and only the RTSP frame-grab snapshot wants one.
   */
  cached(): string | undefined {
    if (this.deps.cloud) return undefined;

    const override = this.deps.override?.trim();
    if (override) {
      const why = this.whyNotRunnable(override);
      if (!why) return override;
      // The user pointed at it, so a silent fall-through would read as the setting being ignored.
      this.deps.error(`[ffmpeg] the configured binary ${override}: ${why}${this.execVerdict()}`);
    }

    // The bare name, looked up on PATH — the self-hosted answer: unpredictable hardware, but a
    // machine whose owner can install a package.
    return this.whyNotRunnable('ffmpeg') === undefined ? 'ffmpeg' : undefined;
  }

  /**
   * Whether this host will run ANY child process at all, asked once and only when something failed.
   *
   * `ENOENT` from `execve` on a file that demonstrably exists has two causes and they need opposite
   * answers: the kernel cannot load that binary's format (wrong architecture — point at a right
   * one), or the platform refuses to exec anything (no binary will ever help). `process.execPath`
   * settles it: it is the Node running this code, so it exists and is the right architecture by
   * construction. If THAT will not start, the host does not do exec — which is what Homey Pro
   * answered on real hardware.
   */
  private execVerdict(): string {
    if (this.execWorks === undefined) {
      try {
        const run = spawnSync(process.execPath, ['--version'], { timeout: 5_000, stdio: 'ignore' });
        this.execWorks = !run.error && run.status === 0;
      } catch {
        this.execWorks = false;
      }
    }
    return this.execWorks
      ? ' — but this host does run other binaries, so the build is wrong for it, not the sandbox'
      : ' — and this host will not start ANY binary, so no ffmpeg of any architecture will run here';
  }

  /** Cached answer for {@link execVerdict}; a host does not change its mind. */
  private execWorks?: boolean;

  /**
   * Why a binary will not run, or `undefined` if it does.
   *
   * The reason is the whole value of this function: `EACCES` and `EPERM` and `ENOEXEC` need
   * different responses, and "does not run here" is not actionable. Reported on real hardware as a
   * bare failure once already, which is why it says which.
   */
  private whyNotRunnable(binary: string): string | undefined {
    if (this.deps.probe) return this.deps.probe(binary) ? undefined : 'probe said no';
    const path = binary.includes('/') || binary.includes('\\');
    try {
      if (path) accessSync(binary, constants.X_OK);
    } catch (err) {
      return `not executable (${codeOf(err)})`;
    }
    try {
      const run = spawnSync(binary, ['-version'], { timeout: 5_000, stdio: 'ignore' });
      if (run.error) return `could not be started (${codeOf(run.error)})`;
      if (run.signal) return `killed by ${run.signal}`;
      return run.status === 0 ? undefined : `exited ${run.status}`;
    } catch (err) {
      return `could not be started (${codeOf(err)})`;
    }
  }
}

const codeOf = (err: unknown): string =>
  (err as { code?: string } | undefined)?.code ?? (err instanceof Error ? err.message : String(err));
