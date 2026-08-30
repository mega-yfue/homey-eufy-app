/**
 * Finding an `ffmpeg` this Homey can actually run — the FALLBACK decoder, not the first choice.
 *
 * Almost nothing in this app needs it. Live streaming does not: `recordFragments()` muxes CMAF with
 * the SDK's own dependency-free `Fmp4Muxer`. The Event image does not: `snapshotStored()` returns a
 * push thumbnail that is already a JPEG. The on-demand Snapshot does not either, usually —
 * lib/snapshot.ts decodes the keyframe in-process with Broadway, which needs no binary and works on
 * every architecture including Homey Cloud.
 *
 * What is left is the one case Broadway cannot take: a stream that is not H.264 Baseline. Only a
 * camera that turns out to be one asks for a binary, and only then is anything fetched — see
 * `EufyApp.ensureFfmpeg`. A Homey whose cameras are all decodable in-process downloads nothing, ever.
 *
 * So this is a nice-to-have, and it is built as one. Nothing here blocks app start, nothing fails a
 * device, and a Homey with no runnable binary simply has no Snapshot image on the cameras that
 * needed one.
 *
 * **A binary IS bundled, for Homey Pro.** `bin/ffmpeg-arm64` and `bin/ffmpeg-arm32` are the same two
 * static builds `com.eufylife.security` ships, byte-for-byte, and they are there because downloading
 * does not work on that hardware: a fetched build lands byte-perfect in `/userdata` and `execve`
 * answers ENOENT, while the old app has run these from its own `bin/` for years. Homey Pro is two
 * known SKUs, so two files cover it exactly.
 *
 * Everywhere else needs no bundle. A self-hosted Homey runs on hardware nobody can predict — and is
 * the one platform where the user owns the box, so `ffmpeg` on `PATH` is a package away and is what
 * this looks for. Homey Cloud will not execute anything, and gets the Event image.
 *
 * **The path is read at CLIENT CONSTRUCTION**, not per call: `EufyMega` copies `ffmpegPath` into its
 * command router when it is built. A binary that lands after the client is up cannot reach it, which
 * is why {@link FfmpegResolver.cached} — the no-network half — is what app start uses, and a download
 * takes effect at the next start. That is a one-time wait on a host that has never had ffmpeg, and it
 * is why the two halves are separate methods rather than one `resolve()`.
 */

import { spawnSync } from 'node:child_process';
import {
  accessSync, constants, createWriteStream, mkdirSync, renameSync, chmodSync, statSync, unlink,
} from 'node:fs';
import { get } from 'node:https';
import { arch, platform } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGunzip } from 'node:zlib';

/**
 * The builds shipped in `bin/`, by the `os.arch()` they are for.
 *
 * Linux only, and only these two: they are Homey Pro 2023 (arm64) and Homey Pro 2019 (arm), the two
 * SKUs that exist. Anything else falls through to `PATH`, which is the right answer on a machine
 * whose owner can install a package.
 */
export const BUNDLED: Readonly<Record<string, string>> = {
  arm64: 'ffmpeg-arm64',
  arm: 'ffmpeg-arm32',
};

/** The bundled build for a host, or `undefined` where none is shipped. */
export function bundledFor(host: Target, dir = bundledDir()): string | undefined {
  if (host.platform !== 'linux') return undefined;
  const name = BUNDLED[host.arch];
  return name ? join(dir, name) : undefined;
}

/**
 * Where `bin/` sits relative to this module.
 *
 * `lib/ffmpeg.js` at runtime, so the app root is one level up. The Homey CLI copies the app directory
 * before compiling TypeScript into it, so the built tree keeps the same shape and this holds in both.
 */
function bundledDir(): string {
  return join(dirname(fileURLToPath(import.meta.url)), '..', 'bin');
}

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

/** The platform/arch pairs that release publishes a build for. Anything else has no download. */
export const DOWNLOAD_TARGETS: Readonly<Record<string, readonly string[]>> = {
  linux: ['x64', 'ia32', 'arm64', 'arm'],
  darwin: ['x64', 'arm64'],
  win32: ['x64', 'ia32'],
  freebsd: ['x64'],
};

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

/**
 * The settings key that remembers a host which downloaded a good binary and could not run it.
 *
 * Measured on a Homey Pro: the fetched file was byte-identical to upstream — 49,935 KB, a valid
 * statically-linked aarch64 ELF, no interpreter to be missing — `access(X_OK)` passed, and `execve`
 * answered ENOENT. So the bytes were never the problem and a second download cannot fix it. Without
 * this the app re-fetched 49 MB on every single start, forever, for a binary it would never run.
 */
export const CANNOT_EXEC = 'ffmpegCannotExec';

/** What the resolver needs of its host. */
export interface FfmpegHost {
  log(...args: unknown[]): void;
  error(...args: unknown[]): void;
  /** An explicit path the user set, which wins over everything. */
  override?: string;
  /** Whether this host has already proved it cannot run a downloaded binary. */
  cannotExec?: boolean;
  /** Remember that, so no later start repeats the download. */
  rememberCannotExec?: () => void;
  /** Homey Cloud runs the app in Athom's sandbox: nothing is downloaded and nothing is spawned. */
  cloud?: boolean;
  /** Injectable for tests. */
  host?: Target;
  dir?: string;
  /** The shipped binary for this host. Injectable so a test does not depend on `bin/` being present. */
  bundled?: string;
  /**
   * How a candidate is proved to run. Injectable so the preference order can be tested without
   * depending on whether the machine running the tests happens to have ffmpeg.
   */
  probe?: (binary: string) => boolean;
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
   * A binary this host can run **right now**, without touching the network.
   *
   * In preference order: the path the user set, a build already downloaded, then whatever `ffmpeg`
   * resolves to on `PATH`. Each is proved by running `-version` rather than by a `stat`, because the
   * failure that matters is not "missing" but "present and not runnable here" — a binary restored
   * from a backup of a different Homey, or one built against another libc.
   */
  cached(): string | undefined {
    if (this.deps.cloud) return undefined;

    const override = this.deps.override?.trim();
    if (override) {
      const why = this.whyNotRunnable(override);
      if (!why) return override;
      this.deps.error(`[ffmpeg] the configured binary ${override}: ${why}`);
    }

    // What this app SHIPS, before anything it might find. On a Homey Pro it is the only thing that
    // runs, and on a self-hosted ARM box it is a build known to work rather than whatever is installed.
    const bundled = this.deps.bundled ?? bundledFor(this.host);
    if (bundled) {
      const why = this.whyNotRunnable(bundled);
      if (!why) return bundled;
      this.deps.error(`[ffmpeg] the bundled binary ${bundled}: ${why}${this.execVerdict()}`);
    }

    const target = targetFor(this.host);
    if (target) {
      const downloaded = cachePathFor(target, this.dir);
      if (this.runnable(downloaded)) return downloaded;
    }

    // The bare name, looked up on PATH — the same resolution the SDK would do for itself. This is the
    // self-hosted answer: unpredictable hardware, but a machine whose owner can install a package.
    return this.runnable('ffmpeg') ? 'ffmpeg' : undefined;
  }

  /**
   * Fetch a matching static build and cache it, answering the path.
   *
   * Only ever called when {@link cached} found nothing, and never on Homey Cloud. Returns `undefined`
   * rather than throwing for every ordinary failure — no published build for this host, no network,
   * a binary that will not run — because the caller's response to all of them is the same: carry on
   * without a Snapshot image.
   */
  async fetch(): Promise<string | undefined> {
    if (this.deps.cloud) return undefined;
    if (this.deps.cannotExec) {
      this.deps.log('[ffmpeg] this Homey has already proved it will not run a downloaded binary — not fetching again');
      return undefined;
    }

    if (this.deps.bundled ?? bundledFor(this.host)) {
      // The shipped build did not run, and a downloaded one is the same architecture — it will not
      // run either. This is the Homey Pro case, where nothing fetched has ever been executable.
      this.deps.log('[ffmpeg] a build is bundled for this host and did not run; not downloading another');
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

    let bytes = 0;
    try {
      mkdirSync(this.dir, { recursive: true });
      const tmp = `${dest}.part`;
      await download(url, tmp);
      chmodSync(tmp, 0o755);
      bytes = statSync(tmp).size;
      renameSync(tmp, dest);
    } catch (err) {
      this.deps.error('[ffmpeg] download failed', err);
      return undefined;
    }

    const why = this.whyNotRunnable(dest);
    if (why) {
      // The size separates a bad download from a host that will not run a good one: a build for this
      // architecture is tens of megabytes, so a few kilobytes means the transfer or the gunzip failed.
      // The download worked and the host will not run it. Remembered rather than retried: a second
      // copy of the same bytes cannot be more runnable than the first, and 49 MB per app start is a
      // real cost on a device this size. The size is logged so a genuinely bad transfer — kilobytes
      // rather than tens of megabytes — is still distinguishable from a host that refuses a good one.
      this.deps.rememberCannotExec?.();
      this.deps.error(
        `[ffmpeg] ${dest} (${Math.round(bytes / 1024)} KB): ${why}.` +
          ' The download itself is fine, so this Homey will not run a binary from there at all.' +
          ' Snapshots use the in-process decoder; set an ffmpeg path in the app settings to override.' +
          ' Not fetching again.',
      );
      return undefined;
    }
    this.deps.log(`[ffmpeg] ready at ${dest}`);
    return dest;
  }

  /**
   * Whether a path is an ffmpeg that runs, proved by running it.
   *
   * `spawnSync` on purpose: this answers a branch the caller has to take before building the client,
   * and it is at most a few milliseconds against a binary that is already in the page cache.
   */
  private runnable(binary: string): boolean {
    return this.whyNotRunnable(binary) === undefined;
  }

  /**
   * Whether this host will run ANY child process at all, asked once and only when something failed.
   *
   * `ENOENT` from `execve` on a file that demonstrably exists has two causes and they need opposite
   * answers: the kernel cannot load that binary's format (wrong architecture — ship or fetch a
   * different build), or the sandbox refuses to exec anything (no binary will ever help, and the
   * 88 MB in `bin/` is dead weight on this platform).
   *
   * `process.execPath` settles it. It is the Node running this code, so it exists, it is the right
   * architecture by construction, and it is cheap to ask for its version. If THAT will not start,
   * the host does not do exec.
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
   * Whether this host has been shown to refuse every child process.
   *
   * `undefined` until something failed and {@link execVerdict} was asked. A host that answers `true`
   * here can never run ffmpeg, whatever is shipped or fetched — so the caller should remember it
   * rather than re-deriving it on every start.
   */
  get execBlocked(): boolean | undefined {
    return this.execWorks === undefined ? undefined : !this.execWorks;
  }

  /**
   * Why a binary will not run, or `undefined` if it does.
   *
   * The reason is the whole value of this function. "Does not run here" is not actionable and the
   * causes need different answers: `EACCES` on a path under `/userdata` means the filesystem is
   * mounted `noexec` and NO downloaded binary will ever run there, whatever we fetch; `EPERM` means
   * the sandbox forbids exec at all; `ENOEXEC` means the bytes are wrong — a truncated download, or a
   * build for another architecture. Reported on real hardware as a bare failure once already, which
   * is why it now says which.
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
 * not follow them. A failure at any stage removes the partial file: a truncated binary that survives
 * would be found by `cached()` on the next start, fail its `-version`, and be re-downloaded — which
 * works, but wastes the bandwidth twice over and reads as a mystery in the log.
 */
function download(url: string, dest: string, redirectsLeft = MAX_REDIRECTS): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const file = createWriteStream(dest);
    const fail = (err: Error): void => {
      file.close();
      unlink(dest, () => reject(err));
    };

    const request = get(url, { headers: { 'User-Agent': 'homey-eufy' } }, (response) => {
      const status = response.statusCode ?? 0;
      const location = response.headers.location;
      if (status >= 300 && status < 400 && location) {
        response.resume();
        file.close();
        unlink(dest, () => {
          if (redirectsLeft <= 0) reject(new Error('too many redirects'));
          else download(location, dest, redirectsLeft - 1).then(resolve, reject);
        });
        return;
      }
      if (status !== 200) {
        response.resume();
        fail(new Error(`HTTP ${status}`));
        return;
      }

      const gunzip = createGunzip();
      response.on('error', fail);
      gunzip.on('error', fail);
      file.on('error', (err) => unlink(dest, () => reject(err)));
      file.on('finish', () => file.close(() => resolve()));
      response.pipe(gunzip).pipe(file);
    });
    request.on('error', fail);
  });
}

/** An errno code off a thrown or returned error, for a log line that names the cause. */
function codeOf(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : err instanceof Error ? err.message : String(err);
}
