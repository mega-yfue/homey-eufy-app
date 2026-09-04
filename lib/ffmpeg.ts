/**
 * Finding an `ffmpeg` this host can actually run — and fetching one into `/userdata` when it has none.
 *
 * Almost nothing in this app needs one. Live video is eufy's own RTSP, served by the station, and
 * the on-demand snapshot is decoded in-process (lib/snapshot.ts). What a binary adds is the RTSP
 * frame-grab snapshot for streams the in-process decoder refuses, and the SDK's own `snapshotLive()`.
 * So this is a nice-to-have and is built as one: nothing here blocks app start, nothing fails a
 * device, and a host with no runnable binary simply has no Snapshot image on the cameras that needed
 * one.
 *
 * Resolution, in order: the path the user set, a build already downloaded into `/userdata`, then
 * `ffmpeg` on `PATH`. Each is proved by running `-version` rather than by a `stat`, because the
 * failure that matters is not "missing" but "present and not runnable here" — a binary restored from
 * the backup of a different Homey, or one built against another libc.
 *
 * When none of those runs, {@link FfmpegResolver.fetch} downloads the static build published for
 * this OS and architecture, lands it under {@link DOWNLOAD_DIR}, marks it executable, and proves it
 * the same way. `/userdata` is the one writable directory a Homey app has and it survives app
 * updates, so the download happens once per host, not once per release.
 *
 * A host that downloads a perfectly good binary and still cannot run it — measured on a Homey Pro,
 * where `execve` answers ENOENT for a byte-perfect static build and for Node's own `process.execPath`
 * alike — is remembered through {@link CANNOT_EXEC}, so no later start pays for the same download
 * again. Homey Cloud runs the app in Athom's sandbox: nothing is spawned there, so nothing is probed
 * and nothing is fetched.
 *
 * **The path is read at CLIENT CONSTRUCTION** by the SDK: `EufyMega` copies `ffmpegPath` into its
 * command router when it is built, so a download that lands after the client is up reaches the
 * app's own RTSP frame-grab straight away (it reads `ffmpegPath` per call) but reaches the SDK's
 * snapshot path only at the next start.
 */

import { spawnSync } from 'node:child_process';
import {
  accessSync, chmodSync, constants, createWriteStream, mkdirSync, renameSync, statSync, unlink,
} from 'node:fs';
import { get } from 'node:https';
import { arch, platform } from 'node:os';
import { join } from 'node:path';
import { createGunzip } from 'node:zlib';

/**
 * Where a downloaded binary is kept.
 *
 * `/userdata` is the one writable directory a Homey app has, and it survives app updates — so the
 * download happens once per Homey, not once per release.
 */
export const DOWNLOAD_DIR = '/userdata/bin';

/**
 * The release of `eugeneware/ffmpeg-static` to fetch from.
 *
 * Pinned rather than tracking latest: the URL is fetched by a device with no user watching, and a
 * moving target would turn an upstream retag into a silent behaviour change on every Homey at once.
 */
export const FFMPEG_STATIC_RELEASE = 'b6.1.1';

/**
 * The platform/arch pairs that release publishes a build for, by `os.platform()` and `os.arch()`.
 * Anything else has no download. (The release has no `win32/ia32` or `freebsd` asset — checked.)
 */
export const DOWNLOAD_TARGETS: Readonly<Record<string, readonly string[]>> = {
  linux: ['x64', 'ia32', 'arm64', 'arm'],
  darwin: ['x64', 'arm64'],
  win32: ['x64'],
};

/**
 * Below this many bytes a "download" is a failed transfer, not a binary. A static ffmpeg for any of
 * the targets above is tens of megabytes; a redirect page or a truncated gunzip is kilobytes.
 */
export const MIN_BINARY_BYTES = 1 << 20;

/**
 * The settings key that remembers a host which downloaded a good binary and could not run it.
 *
 * Measured on a Homey Pro: the fetched file was byte-identical to upstream — 49,935 KB, a valid
 * statically-linked aarch64 ELF, no interpreter to be missing — `access(X_OK)` passed, and `execve`
 * answered ENOENT. So the bytes were never the problem and a second download cannot fix it. Without
 * this the app would re-fetch 49 MB on every single start, forever, for a binary it will never run.
 */
export const CANNOT_EXEC = 'ffmpegCannotExec';

/** The host this app is running on, as far as picking a binary needs. */
export interface Target {
  platform: string;
  arch: string;
}

/** This host, or `null` where no build is published for it. */
export function targetFor(host: Target): Target | null {
  return DOWNLOAD_TARGETS[host.platform]?.includes(host.arch) ? host : null;
}

/** Where a target's binary is cached. Named by target so a restored `/userdata` cannot be wrong. */
export function cachePathFor(target: Target, dir: string = DOWNLOAD_DIR): string {
  return join(dir, `ffmpeg-${target.platform}-${target.arch}${target.platform === 'win32' ? '.exe' : ''}`);
}

/** The release asset for a target — a bare gzipped binary, so unpacking needs no tar or zip. */
export function downloadUrlFor(target: Target, release: string = FFMPEG_STATIC_RELEASE): string {
  return (
    `https://github.com/eugeneware/ffmpeg-static/releases/download/${release}` +
    `/ffmpeg-${target.platform}-${target.arch}.gz`
  );
}

/** What the resolver needs of its host. */
export interface FfmpegHost {
  log(...args: unknown[]): void;
  error(...args: unknown[]): void;
  /** An explicit path the user set, which wins over everything. */
  override?: string;
  /** Homey Cloud runs the app in Athom's sandbox: nothing is spawned, so nothing is probed or fetched. */
  cloud?: boolean;
  /** Whether this host has already proved it cannot run a downloaded binary. */
  cannotExec?: boolean;
  /** Remember that, so no later start repeats the download. */
  rememberCannotExec?: () => void;
  /** The host to pick a build for. Defaults to this machine; injectable for tests. */
  host?: Target;
  /** Where downloads land. Defaults to {@link DOWNLOAD_DIR}; injectable for tests. */
  dir?: string;
  /**
   * How a candidate is proved to run. Injectable so the preference order can be tested without
   * depending on whether the machine running the tests happens to have ffmpeg.
   */
  probe?: (binary: string) => boolean;
  /** How a URL is fetched and unpacked to a path. Injectable so a test never touches the network. */
  fetchFile?: (url: string, dest: string) => Promise<void>;
}

const MAX_REDIRECTS = 5;

export class FfmpegResolver {
  private readonly dir: string;
  private readonly host: Target;

  constructor(private readonly deps: FfmpegHost) {
    this.dir = deps.dir ?? DOWNLOAD_DIR;
    this.host = deps.host ?? { platform: platform(), arch: arch() };
  }

  /**
   * A binary this host can run **right now**, without touching the network — or `undefined`, which
   * costs nothing: every media path works without one, and only the snapshot fallbacks want one.
   *
   * In preference order: the path the user set, a build an earlier start fetched into `/userdata`
   * (a pinned static build known to be right for this host), then whatever `ffmpeg` resolves to on
   * `PATH`.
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

    const target = targetFor(this.host);
    if (target) {
      const downloaded = cachePathFor(target, this.dir);
      if (this.runnable(downloaded)) return downloaded;
    }

    // The bare name, looked up on PATH — the self-hosted answer: unpredictable hardware, but a
    // machine whose owner can install a package.
    return this.runnable('ffmpeg') ? 'ffmpeg' : undefined;
  }

  /**
   * Fetch the static build published for this OS and architecture, cache it under `/userdata`,
   * make it executable, and answer its path once it has proved it runs.
   *
   * Meant to be called only when {@link cached} found nothing. Returns `undefined` rather than
   * throwing for every ordinary failure — no published build for this host, no network, a binary
   * that will not run — because the caller's response to all of them is the same: carry on without
   * the ffmpeg-backed snapshot paths.
   *
   * The file lands beside its final name as `.part` and is renamed into place, so a start that dies
   * mid-download never leaves a half binary where {@link cached} would find it. What arrives is then
   * sorted into three cases. Fewer than {@link MIN_BINARY_BYTES} is a failed transfer, not a binary:
   * it is removed so the next start tries again instead of finding it, failing its `-version`, and
   * reading as a mystery in the log. A full-size file that will not run is the host's doing, not the
   * bytes': it is remembered through `rememberCannotExec` rather than retried, because a second copy
   * of the same bytes cannot be more runnable than the first and tens of megabytes per app start is
   * a real cost on a device this size; the size is logged so a bad transfer that slipped past the
   * floor stays distinguishable from a host that refuses a good one. A file that runs is the answer.
   */
  async fetch(): Promise<string | undefined> {
    if (this.deps.cloud) return undefined;
    if (this.deps.cannotExec) {
      this.deps.log('[ffmpeg] this host has already proved it will not run a downloaded binary — not fetching again');
      return undefined;
    }

    const target = targetFor(this.host);
    if (!target) {
      this.deps.log(`[ffmpeg] no published build for ${this.host.platform}/${this.host.arch}`);
      return undefined;
    }

    const dest = cachePathFor(target, this.dir);
    const url = downloadUrlFor(target);
    this.deps.log(`[ffmpeg] fetching a build for ${target.platform}/${target.arch} from ${url}`);

    const tmp = `${dest}.part`;
    let bytes = 0;
    try {
      mkdirSync(this.dir, { recursive: true });
      await (this.deps.fetchFile ?? download)(url, tmp);
      chmodSync(tmp, 0o755);
      bytes = statSync(tmp).size;
      renameSync(tmp, dest);
    } catch (err) {
      unlink(tmp, () => {});
      this.deps.error('[ffmpeg] download failed', err);
      return undefined;
    }

    if (bytes < MIN_BINARY_BYTES) {
      unlink(dest, () => {});
      this.deps.error(`[ffmpeg] ${dest} is ${bytes} bytes — not an ffmpeg; the download will be retried next start`);
      return undefined;
    }

    const why = this.whyNotRunnable(dest);
    if (why) {
      this.deps.rememberCannotExec?.();
      this.deps.error(
        `[ffmpeg] ${dest} (${Math.round(bytes / 1024)} KB): ${why}${this.execVerdict()}.` +
          ' Not fetching again. Snapshots use the in-process decoder;' +
          ' set an ffmpeg path in the app settings to override.',
      );
      return undefined;
    }

    this.deps.log(`[ffmpeg] ready at ${dest} (${Math.round(bytes / 1024)} KB, executable)`);
    return dest;
  }

  /** Whether a path is an ffmpeg that runs, proved by running it. */
  private runnable(binary: string): boolean {
    return this.whyNotRunnable(binary) === undefined;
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
   * The reason is the whole value of this function: `EACCES` on a path under `/userdata` means the
   * filesystem is mounted `noexec` and no downloaded binary will ever run there; `EPERM` means the
   * sandbox forbids exec at all; `ENOEXEC` means the bytes are wrong — a truncated download, or a
   * build for another architecture. "Does not run here" is not actionable, and this was reported
   * on real hardware as a bare failure once already, which is why it says which.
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

/**
 * Download a gzipped file, unpacking as it lands.
 *
 * Redirects are followed by hand because the release asset is served as one, and `node:https` does
 * not follow them. A failure at any stage removes the partial file: a truncated binary that survived
 * would be found on the next start, fail its `-version`, and be re-downloaded — which works, but
 * wastes the bandwidth twice over and reads as a mystery in the log.
 */
export function download(url: string, dest: string, redirectsLeft = MAX_REDIRECTS): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const request = get(url, { headers: { 'User-Agent': 'homey-eufy' } }, (response) => {
      const status = response.statusCode ?? 0;
      const location = response.headers.location;
      if (status >= 300 && status < 400 && location) {
        response.resume();
        if (redirectsLeft <= 0) reject(new Error('too many redirects'));
        else download(new URL(location, url).href, dest, redirectsLeft - 1).then(resolve, reject);
        return;
      }
      if (status !== 200) {
        response.resume();
        reject(new Error(`HTTP ${status} for ${url}`));
        return;
      }

      const file = createWriteStream(dest);
      const fail = (err: Error): void => {
        response.destroy();
        file.destroy();
        unlink(dest, () => reject(err));
      };
      const gunzip = createGunzip();
      response.on('error', fail);
      gunzip.on('error', fail);
      file.on('error', fail);
      file.on('finish', () => file.close(() => resolve()));
      response.pipe(gunzip).pipe(file);
    });
    request.setTimeout(60_000, () => request.destroy(new Error('timed out waiting for a response')));
    request.on('error', reject);
  });
}

const codeOf = (err: unknown): string =>
  (err as { code?: string } | undefined)?.code ?? (err instanceof Error ? err.message : String(err));
