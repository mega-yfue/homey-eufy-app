/**
 * A camera's RTSP publication: turned on when someone wants to watch, off again when nobody does.
 *
 * eufy's RTSP switch is a **persistent device setting**, not a session — the SDK says so plainly:
 * "an RTSP consumer connects directly to the serving device; the SDK does not observe consumer
 * disconnects and does not withdraw in response." Left on, a camera encodes continuously, which
 * flattens a battery cell and, more awkwardly, may collide with its neighbours: the SDK's doc says a
 * station publishes for **one attached camera at a time** (enabling a second silently withdraws the
 * first), but a field report from another SDK consumer has a HomeBase serving five cameras at once,
 * each on its own channel. Publish-on-demand is correct under either reading — if streams do
 * coexist, parallel tiles simply work; if not, the second tile's publish withdraws the first and the
 * first's URL listener reports it stopped answering.
 *
 * So this wraps the setting in the same model the HLS path already uses, where asking for the URL is
 * what starts the camera and going quiet is what stops it. {@link RtspPublication.url} publishes,
 * waits for the device to actually serve, and hands back an address that has answered a `DESCRIBE`;
 * nothing having asked for {@link idleMs} withdraws it again. Four cameras on one HomeBase then take
 * turns instead of fighting, and none of them encodes for nobody.
 */

import {
  CANDIDATE_PATHS,
  RTSP_PORT,
  describeStatus,
  discoverPath,
  isServed,
  rtspUrl,
  whyNoPath,
  type RtspCredentials,
} from './rtsp.js';

/** The `dev.rtsp()` members this needs. All are verified writes in the SDK. */
export interface RtspCapability {
  publish(): Promise<void>;
  withdraw(): Promise<void>;
  requireAuth(username: string, password: string, scheme?: 'digest' | 'basic'): Promise<void>;
}

export interface RtspPublicationOptions {
  rtsp: RtspCapability;
  /** Credentials already stored on the device, or to store on first publish. */
  credentials: RtspCredentials;
  /** The serving device's LAN address — the station for an attached camera, the camera itself when not. */
  lanIp: () => Promise<string | undefined>;
  /**
   * A path the user supplied, skipping discovery.
   *
   * The candidate list is a guess by construction — the SDK does not report where a device serves —
   * so a model it does not cover has no way in without this. The path is still confirmed with a
   * `DESCRIBE` before use: a typo should fail as "that path is not served", not as a stream that
   * never plays.
   */
  path?: () => string | undefined;
  /**
   * Device truth for the publish switch: what the camera currently REPORTS `rtspStream` to be, or
   * `undefined` when it has not reported. When it is already on (vendor app, a NAS setup), this app
   * writes its OWN credentials but does NOT re-write the switch, and does NOT withdraw it on idle —
   * the switch is someone else's; only the credentials are the app's to set.
   */
  isPublished?: () => boolean | undefined;
  /**
   * A path the DEVICE reported (mined from its cloud record), tried before the built-in candidates
   * but never alone: device-volunteered data is a hint, not a promise the path is served today, so
   * the guesses stay behind it and every candidate is still confirmed with a `DESCRIBE`.
   */
  pathHint?: () => Promise<string | undefined>;
  /** No request for this long withdraws the publication. Default 5 minutes. */
  idleMs?: number;
  log?: (...args: unknown[]) => void;
  /** Seams for tests. */
  probe?: typeof describeStatus;
  wait?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** How long a camera keeps publishing after the last request for its URL. */
const DEFAULT_IDLE_MS = 300_000;

/**
 * How long to wait for a freshly published camera to start serving.
 *
 * Publishing is a param write the station acts on asynchronously — `DESCRIBE` answers 404 until the
 * server is up. Measured on a HomeBase this is well under a second, but a battery camera has to wake
 * first, so the window is generous and the poll is cheap.
 */
const READY_TIMEOUT_MS = 15_000;
const READY_POLL_MS = 750;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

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
  private readonly opts: Required<Omit<RtspPublicationOptions, 'log' | 'path' | 'pathHint' | 'isPublished'>> &
    Pick<RtspPublicationOptions, 'log' | 'path' | 'pathHint' | 'isPublished'>;
  /** The address that last answered a DESCRIBE. Re-verified, not trusted, on the next request. */
  private endpoint?: { host: string; path: string; port: number };
  private published = false;
  /** Whether THIS app turned the switch on — so release() withdraws only what it published. */
  private ownsSwitch = false;
  /** Whether the credentials have been written this run. Cheap to repeat, pointless to. */
  private authorised = false;
  private lastRequestAt = 0;
  private sweeper?: ReturnType<typeof setInterval>;
  /** The resolve in flight, so two viewers opening at once publish once. */
  private resolving?: Promise<string | undefined>;

  constructor(options: RtspPublicationOptions) {
    this.opts = {
      idleMs: options.idleMs ?? DEFAULT_IDLE_MS,
      probe: options.probe ?? describeStatus,
      wait: options.wait ?? sleep,
      now: options.now ?? Date.now,
      ...options,
    };
  }

  private log(...args: unknown[]): void {
    this.opts.log?.('[rtsp]', ...args);
  }

  /**
   * The URL to play, publishing the camera if it is not already.
   *
   * `undefined` means this camera cannot be served over RTSP right now — an unreachable station, a
   * LAN address that moved, or a path this app does not know. Every one of those is a reason for the
   * caller to fall back to the HLS path rather than hand Homey a URL that will not play.
   */
  async url(): Promise<string | undefined> {
    this.lastRequestAt = this.opts.now();
    this.arm();
    // Coalesced: Homey asks for the URL once per viewer, and two viewers opening the same camera at
    // the same moment must not both write the publish param.
    this.resolving ??= this.resolve().finally(() => {
      this.resolving = undefined;
    });
    return await this.resolving;
  }

  private async resolve(): Promise<string | undefined> {
    // A remembered endpoint that still authenticates with OUR credentials is reused as-is.
    const known = this.endpoint;
    if (known && (await this.opts.probe(known.host, known.path, { port: known.port, credentials: this.opts.credentials })) === 200) {
      return rtspUrl(known.host, known.path, this.opts.credentials, known.port);
    }
    this.endpoint = undefined;

    // The app OWNS the credentials. It writes its own pair with requireAuth and plays the URL built
    // from them — so it always knows the credentials without a P2P read or a cloud-record mine, both
    // of which proved unreliable (the record lags a vendor-app regeneration, and a camera whose RTSP
    // serves fine over TCP can still have its P2P unreachable, which is where the live read dies).
    // Publishing opens the station's session on demand and yields the address; a miss is retried on
    // its far side, and a camera with no address even then is withdrawn rather than left encoding.
    let address = await this.opts.lanIp();
    await this.publish();
    address ??= await this.opts.lanIp();
    if (!address) {
      this.log('no LAN address for the serving device — set one in the device settings to use RTSP');
      await this.release();
      return undefined;
    }
    const [host, port] = splitAddress(address);

    const path = await this.waitForPath(host, port);
    if (!path) return undefined; // waitForPath has already said what it found

    // Our credentials may take a moment to take effect on the device after requireAuth — confirm a
    // DESCRIBE authenticates with them, retrying briefly for that propagation before giving up. If
    // the device never accepts them the URL is still handed over: an open endpoint ignores the
    // credentials and serves anyway, so a chance beats withholding it.
    if (!(await this.confirmCredentials(host, path, port))) {
      this.log("heads-up: the device did not accept this app's RTSP credentials within the window; the stream may not authenticate");
    }
    this.endpoint = { host, path, port };
    return rtspUrl(host, path, this.opts.credentials, port);
  }

  /**
   * Publish the stream under THIS app's credentials — the only flow now.
   *
   * requireAuth writes the app's own pair (Basic: the player authenticates from the URL alone), and
   * the switch is turned on. When the device already reports the switch on, the switch write is
   * skipped but the credentials are still written — that is the whole point, so the app knows the
   * pair the stream will enforce. Idempotent: both writes happen once per publication.
   */
  private async publish(): Promise<void> {
    if (!this.authorised) {
      // Basic, not the vendor app's Digest default: the credentials reach Homey inside the URL and
      // nothing else, so the player has to authenticate from URL credentials alone — Basic is what
      // every RTSP client does that with. Digest costs a challenge round-trip the player may not
      // answer, and the failure mode is a tile that never loads.
      await this.opts.rtsp.requireAuth(this.opts.credentials.username, this.opts.credentials.password, 'basic');
      this.authorised = true;
    }
    if (this.published) return;
    // Turn the switch on only when the device does not already report it on — re-writing a running
    // publication is what was observed cycling the server out from under it. When we do turn it on,
    // it is ours to turn off again on idle.
    if (this.opts.isPublished?.() !== true) {
      await this.opts.rtsp.publish();
      this.ownsSwitch = true;
    }
    this.published = true;
    this.log('published');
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
    // report the wrong reason for the failure. A device-reported hint, by contrast, goes in FRONT
    // of the guesses: better evidence first, but a stale record must not cost the working fallback.
    const supplied = this.opts.path?.();
    const hint = supplied ? undefined : await this.opts.pathHint?.();
    const candidates = supplied
      ? [supplied]
      : hint
        ? [hint, ...CANDIDATE_PATHS.filter((p) => p !== hint)]
        : undefined;

    const deadline = this.opts.now() + READY_TIMEOUT_MS;
    let last: Awaited<ReturnType<typeof discoverPath>> | undefined;
    for (let attempt = Math.ceil(READY_TIMEOUT_MS / READY_POLL_MS); attempt > 0; attempt--) {
      last = await discoverPath(host, { probe: this.opts.probe, candidates, port });
      if (last.path) return last.path;
      if (this.opts.now() >= deadline) break;
      await this.opts.wait(READY_POLL_MS);
    }
    // The reason, not just the failure: "nothing is listening" and "listening, wrong path" need
    // different fixes, and only one of them is a list this app can widen.
    if (last) this.log(`published, but ${whyNoPath(last.tried, host, port)}`);
    return undefined;
  }

  /**
   * Prove this camera can actually be served over RTSP, then put it back down.
   *
   * Publishing and probing is the ONLY way to find out: the port is not open until the camera
   * publishes, so nothing can be learned without turning it on. Answers the path it served, or
   * `undefined` — which is a caller's cue to use a path that does work rather than to register a
   * handle that will throw at every play.
   */
  async verify(): Promise<string | undefined> {
    try {
      await this.resolve();
      return this.endpoint?.path;
    } finally {
      await this.release();
    }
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
      await this.opts.rtsp.withdraw();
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
