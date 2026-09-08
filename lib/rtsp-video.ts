/**
 * A camera's RTSP publication: turned on when someone wants to watch, off again when nobody does.
 *
 * eufy's RTSP switch is a **persistent device setting**, not a session — the SDK says so plainly:
 * "an RTSP consumer connects directly to the serving device; the SDK does not observe consumer
 * disconnects and does not withdraw in response." Left on, a camera encodes continuously, which
 * flattens a battery cell and, more awkwardly, may collide with its neighbours: the SDK's doc says a
 * station publishes for **one attached camera at a time** (enabling a second silently withdraws the
 * first). Publish-on-demand is correct either way — if streams coexist, parallel tiles work; if not,
 * the second tile's publish withdraws the first and the first's URL listener reports it stopped.
 *
 * **The URL is assembled, not device-reported.** `dev.rtsp()` publishes and stores credentials but
 * does not report where the stream serves — and on HomeBase-attached cameras it does not push a URL at
 * all (confirmed on hardware: the publish/test-stream wire returns no rtsp:// payload). So this app
 * OWNS the credentials — it writes its own pair with `requireAuth` and assembles
 * `rtsp://user:pass@<lan-ip>:<port>/<path>` from them — and confirms the path against the real device
 * with a `DESCRIBE` before handing Homey anything (see lib/rtsp.ts). {@link RtspPublication.url}
 * publishes, finds the served path, and hands back an address that has answered; nothing having asked
 * for {@link idleMs} withdraws it again.
 *
 * Every SDK op is time-bounded: a P2P publish/withdraw to a camera that never finishes connecting is
 * exactly what left a switch on all night, so an op that never returns is abandoned and the camera
 * turned off, rather than left encoding.
 */

import {
  CANDIDATE_PATHS,
  RTSP_PORT,
  describeStatus,
  discoverPath,
  rtspUrl,
  whyNoPath,
  type RtspCredentials,
} from './rtsp.js';
import { withTimeout, type TimeoutClock } from './with-timeout.js';

/** The `dev.rtsp()` members this needs. All are verified writes in the SDK. */
export interface RtspCapability {
  publish(): Promise<void>;
  withdraw(): Promise<void>;
  requireAuth(username: string, password: string, scheme?: 'digest' | 'basic'): Promise<void>;
}

export interface RtspPublicationOptions {
  rtsp: RtspCapability;
  /** Credentials this app stores on the device and embeds in the URL it assembles. */
  credentials: RtspCredentials;
  /** The serving device's LAN address — the station for an attached camera, the camera itself when not. */
  lanIp: () => Promise<string | undefined>;
  /**
   * A path the user supplied, skipping discovery. The candidate list is a guess by construction, so a
   * model it does not cover has no way in without this — but the path is still confirmed with a
   * `DESCRIBE` before use, so a typo fails as "not served" rather than as a stream that never plays.
   */
  path?: () => string | undefined;
  /**
   * Device truth for the publish switch: what the camera currently REPORTS `rtspStream` to be, or
   * `undefined` when it has not reported. When it is already on (vendor app, a NAS setup), this app
   * writes its OWN credentials but does NOT re-write the switch, and does NOT withdraw it on idle —
   * the switch is someone else's; only the credentials are the app's to set.
   */
  isPublished?: () => boolean | undefined;
  /** No request for this long withdraws the publication. Default 1 minute. */
  idleMs?: number;
  /**
   * How long any single SDK operation — publish, withdraw, or requireAuth — may run before it is
   * abandoned. An unbounded P2P command to a camera that never finishes connecting is what left a
   * switch on all night: {@link resolve} could not complete, so it never withdrew. Default 20s.
   */
  opTimeoutMs?: number;
  log?: (...args: unknown[]) => void;
  /** Seams for tests. */
  probe?: typeof describeStatus;
  wait?: (ms: number) => Promise<void>;
  now?: () => number;
  /** The timer the operation bound uses. Defaults to the process clock; Homey passes its own. */
  clock?: TimeoutClock;
}

/**
 * How long a camera keeps publishing after the LAST request for its URL — then a switch this app
 * turned on is withdrawn, cycling it off promptly once the stream is gone.
 *
 * Homey re-requests the URL every ~20 s while the native player is streaming, so the grace only has to
 * outlast a couple of those to never cut an active view; a minute clears that with margin and turns
 * the camera off about a minute after the tile closes. A publication the app did NOT turn on is never
 * withdrawn regardless — see `release`.
 */
const DEFAULT_IDLE_MS = 60_000;

/**
 * How long to wait for a freshly published camera to start serving.
 *
 * Publishing is a param write the station acts on asynchronously — `DESCRIBE` answers 404 until the
 * server is up. Measured on a HomeBase this is well under a second, but a battery camera has to wake
 * first, so the window is generous and the poll is cheap.
 */
const READY_TIMEOUT_MS = 15_000;
const READY_POLL_MS = 750;

/**
 * How long a camera that produced no URL is left alone before the whole resolve is tried again.
 *
 * Homey asks for a URL far more often than a camera changes its mind about having one, and every ask
 * that got through ran a publish plus path discovery. Answering "still no" from memory costs nothing,
 * and the cases that would change the answer — a camera coming online, a station rebooting — take far
 * longer than this.
 */
const NO_URL_BACKOFF_MS = 5 * 60_000;

/** How long any single SDK operation may run before it is abandoned. See {@link RtspPublicationOptions.opTimeoutMs}. */
const DEFAULT_OP_TIMEOUT_MS = 20_000;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** The process clock, unref'd so a pending operation bound never keeps Homey alive on its own. */
const PROCESS_CLOCK: TimeoutClock = {
  setTimeout: (fn, ms) => {
    const handle = setTimeout(fn, ms);
    (handle as { unref?: () => void }).unref?.();
    return handle;
  },
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** `10.0.0.5` or `10.0.0.5:8554` → host and port. */
export function splitAddress(address: string, fallbackPort = RTSP_PORT): [string, number] {
  const at = address.lastIndexOf(':');
  if (at <= 0) return [address, fallbackPort];
  const port = Number(address.slice(at + 1));
  return Number.isInteger(port) && port > 0 && port < 65536
    ? [address.slice(0, at), port]
    : [address, fallbackPort];
}

export class RtspPublication {
  private readonly opts: Required<Omit<RtspPublicationOptions, 'log' | 'path' | 'isPublished'>> &
    Pick<RtspPublicationOptions, 'log' | 'path' | 'isPublished'>;
  /** The address that last answered a DESCRIBE. Re-verified, not trusted, on the next request. */
  private endpoint?: { host: string; path: string; port: number };
  private published = false;
  /** Whether THIS app turned the switch on — so release() withdraws only what it published. */
  private ownsSwitch = false;
  /** Whether the credentials have been written this run. Cheap to repeat, pointless to. */
  private authorised = false;
  private lastRequestAt = 0;
  /** When a camera that produced no URL may be asked again. See {@link NO_URL_BACKOFF_MS}. */
  private retryNoUrlAt = 0;
  private sweeper?: ReturnType<typeof setInterval>;
  /** The resolve in flight, so two viewers opening at once publish once. */
  private resolving?: Promise<string | undefined>;

  constructor(options: RtspPublicationOptions) {
    // Spread FIRST, then apply defaults with `??`. The other order let a caller passing an explicit
    // `idleMs: undefined` clobber the default, and `Math.floor(undefined / 3)` is NaN — a `setInterval`
    // of NaN fires in a tight loop. Defaults have to win over an absent-but-present option.
    this.opts = {
      ...options,
      idleMs: options.idleMs ?? DEFAULT_IDLE_MS,
      opTimeoutMs: options.opTimeoutMs ?? DEFAULT_OP_TIMEOUT_MS,
      probe: options.probe ?? describeStatus,
      wait: options.wait ?? sleep,
      now: options.now ?? Date.now,
      clock: options.clock ?? PROCESS_CLOCK,
    };
  }

  private log(...args: unknown[]): void {
    this.opts.log?.('[rtsp]', ...args);
  }

  /**
   * Bound one SDK operation in time.
   *
   * A P2P command to a battery camera can sit unresolved indefinitely when the device is slow to wake
   * or never connects; awaiting it unbounded is what left a publish switch on all night. On timeout the
   * returned promise rejects (the caller then withdraws), while the operation's own handlers stay
   * attached so a late rejection is consumed rather than surfacing as a fatal unhandled rejection.
   */
  private bounded<T>(op: Promise<T>, label: string): Promise<T> {
    return withTimeout(
      op,
      this.opts.opTimeoutMs,
      () => new Error(`rtsp ${label} timed out after ${this.opts.opTimeoutMs} ms`),
      this.opts.clock,
      () => this.log(`${label} timed out after ${this.opts.opTimeoutMs} ms`),
    );
  }

  /**
   * The URL to play, publishing the camera if it is not already.
   *
   * `undefined` means this camera cannot be served over RTSP right now — an unreachable station, a
   * LAN address that moved, or a path this app does not know. RTSP is the only live path, so the
   * caller leaves the tile without live video rather than hand Homey a URL that will not play.
   */
  async url(): Promise<string | undefined> {
    this.lastRequestAt = this.opts.now();
    // A camera that answered "no URL" recently is answered from memory, without publishing it again.
    if (this.opts.now() < this.retryNoUrlAt) return undefined;
    this.arm();
    // Coalesced: Homey asks for the URL once per viewer, and two viewers opening the same camera at
    // the same moment must not both write the publish param.
    this.resolving ??= this.resolve().finally(() => {
      this.resolving = undefined;
    });
    return await this.resolving;
  }

  private async resolve(): Promise<string | undefined> {
    try {
      // A remembered endpoint that still authenticates with OUR credentials is reused as-is.
      const known = this.endpoint;
      if (
        known &&
        (await this.opts.probe(known.host, known.path, { port: known.port, credentials: this.opts.credentials })) === 200
      ) {
        return rtspUrl(known.host, known.path, this.opts.credentials, known.port);
      }
      this.endpoint = undefined;

      // The app OWNS the credentials: it writes its own pair and plays the URL built from them, so it
      // always knows them without a device-reported URL (which HomeBase-attached cameras never push).
      // Publishing opens the station's session on demand and can surface the address, so the LAN IP is
      // read on both sides of it; a camera with no address even then is withdrawn, not left encoding.
      let address = await this.opts.lanIp();
      await this.publish();
      address ??= await this.opts.lanIp();
      if (!address) {
        this.log('no LAN address for the serving device; no live video');
        return await this.giveUp();
      }
      const [host, port] = splitAddress(address);

      const path = await this.waitForPath(host, port);
      if (!path) return await this.giveUp(); // waitForPath has already said what it found

      // The app's credentials may take a moment to take effect after requireAuth — confirm a DESCRIBE
      // authenticates with them, retrying briefly. If the device never accepts them the URL is still
      // handed over: an open endpoint ignores the credentials and serves anyway, so a chance beats
      // withholding it.
      if (!(await this.confirmCredentials(host, path, port))) {
        this.log("heads-up: the device did not accept this app's RTSP credentials in the window; the stream may not authenticate");
      }
      this.endpoint = { host, path, port };
      this.retryNoUrlAt = 0;
      this.log('serving the assembled RTSP URL under the app-owned credentials');
      return rtspUrl(host, path, this.opts.credentials, port);
    } catch (err) {
      // Any failure — a publish that ran past its bound, or a rejected command — must still turn the
      // camera off. The switch may already have gone on (or the SDK reports it on) even when the
      // command never resolved, so nothing may withdraw it unless this does. `release` only acts on a
      // switch this app owns.
      this.log('could not establish RTSP; withdrawing', err);
      return await this.giveUp();
    }
  }

  /** No URL this cycle: back off, withdraw what we turned on, and report nothing to serve. */
  private async giveUp(): Promise<undefined> {
    this.retryNoUrlAt = this.opts.now() + NO_URL_BACKOFF_MS;
    await this.release();
    return undefined;
  }

  /**
   * Publish the stream under THIS app's credentials.
   *
   * `requireAuth` writes the app's own pair (Basic: the player authenticates from the URL alone), and
   * the switch is turned on when the device does not already report it on. A camera the vendor app (or
   * a NAS) already turned on keeps its switch — not re-written, not withdrawn on idle — but still gets
   * the credentials written, which is the whole point: the app must know the pair the stream enforces.
   * Every write is bounded, and ownership is claimed BEFORE the switch write so a publish that hangs is
   * still withdrawn (the overnight battery-drain fix).
   */
  private async publish(): Promise<void> {
    if (!this.authorised) {
      // Basic, not the vendor app's Digest default: the credentials reach Homey inside the URL and
      // nothing else, so the player authenticates from URL credentials alone — Basic is what every
      // RTSP client does that with. Digest costs a challenge round-trip the player may not answer.
      await this.bounded(
        this.opts.rtsp.requireAuth(this.opts.credentials.username, this.opts.credentials.password, 'basic'),
        'requireAuth',
      );
      this.authorised = true;
    }
    if (this.published) return;
    // Claim published (and ownership, when we turn it on) BEFORE the switch write: a publish that hangs
    // or times out may still have turned the camera on, so `release` has to know there is a switch of
    // ours to withdraw. Withdrawing one that never actually went on is harmless.
    this.published = true;
    if (this.opts.isPublished?.() !== true) {
      this.ownsSwitch = true;
      await this.bounded(this.opts.rtsp.publish(), 'publish');
    }
    this.log(this.ownsSwitch ? 'published' : 'already published on the device; writing our credentials');
  }

  /**
   * Confirm the app's credentials authenticate a DESCRIBE, retrying for the propagation delay after
   * requireAuth. Returns true on the first authenticated 200.
   */
  private async confirmCredentials(host: string, path: string, port: number): Promise<boolean> {
    for (let attempt = 4; attempt > 0; attempt--) {
      if ((await this.opts.probe(host, path, { port, credentials: this.opts.credentials })) === 200) return true;
      if (attempt > 1) await this.opts.wait(READY_POLL_MS);
    }
    return false;
  }

  /**
   * Poll until the device actually serves something, or the window runs out.
   *
   * Bounded by BOTH a deadline and an attempt count. The clock is the meaningful limit; the count is
   * what makes the loop terminate anyway if `now()` is frozen or non-monotonic, which is the
   * difference between a slow answer and a hung app.
   */
  private async waitForPath(host: string, port: number): Promise<string | undefined> {
    // A path the user gave is the only candidate — trying the built-in guesses after it would just
    // report the wrong reason for the failure.
    const supplied = this.opts.path?.();
    const candidates = supplied ? [supplied] : undefined;

    const deadline = this.opts.now() + READY_TIMEOUT_MS;
    let last: Awaited<ReturnType<typeof discoverPath>> | undefined;
    for (let attempt = Math.ceil(READY_TIMEOUT_MS / READY_POLL_MS); attempt > 0; attempt--) {
      last = await discoverPath(host, { probe: this.opts.probe, candidates: candidates ?? CANDIDATE_PATHS, port });
      if (last.path) return last.path;
      if (this.opts.now() >= deadline) break;
      await this.opts.wait(READY_POLL_MS);
    }
    // The reason, not just the failure: "nothing is listening" and "listening, wrong path" need
    // different fixes, and only one of them is a list this app can widen.
    if (last) this.log(`published, but ${whyNoPath(last.tried, host, port)}`);
    return undefined;
  }

  /** Withdraw now. Called on idle, and when the device goes away. */
  async release(): Promise<void> {
    this.disarm();
    this.endpoint = undefined;
    if (!this.published) return;
    this.published = false;
    if (!this.ownsSwitch) return; // the switch was already on when we attached — not ours to turn off
    this.ownsSwitch = false;
    try {
      await this.bounded(this.opts.rtsp.withdraw(), 'withdraw');
      this.log('withdrawn');
    } catch (err) {
      // Worth saying, not worth throwing: the caller is usually on its way out anyway, and the
      // station drops the publication when the camera next reports in.
      this.log('withdraw failed', err);
    }
  }

  /** Whether this camera is publishing right now. */
  get isPublished(): boolean {
    return this.published;
  }

  private arm(): void {
    if (this.sweeper) return;
    this.sweeper = setInterval(() => void this.sweep(), Math.max(1000, Math.floor(this.opts.idleMs / 3)));
    this.sweeper.unref?.();
  }

  private disarm(): void {
    if (!this.sweeper) return;
    clearInterval(this.sweeper);
    this.sweeper = undefined;
  }

  private async sweep(): Promise<void> {
    if (!this.published) return void this.disarm();
    if (this.opts.now() - this.lastRequestAt < this.opts.idleMs) return;
    this.log('idle');
    await this.release();
  }
}
