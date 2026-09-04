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
 * So this wraps the setting in an on-demand model, where asking for the URL is what starts the camera
 * and going quiet is what stops it. {@link RtspPublication.url} publishes,
 * waits for the device to actually serve, and hands back an address that has answered a `DESCRIBE`;
 * nothing having asked for {@link idleMs} withdraws it again. Four cameras on one HomeBase then take
 * turns instead of fighting, and none of them encodes for nobody.
 */

import { RTSP_PORT, describeStatus } from './rtsp.js';

/** The `dev.rtsp()` members this needs. All are verified writes in the SDK. */
export interface RtspCapability {
  publish(): Promise<void>;
  withdraw(): Promise<void>;
}

export interface RtspPublicationOptions {
  rtsp: RtspCapability;
  /**
   * Device truth for the publish switch: what the camera currently REPORTS `rtspStream` to be, or
   * `undefined` when it has not reported. When it is already on (vendor app, a NAS setup) the switch
   * is left exactly as it is — not re-written, not withdrawn on idle — and its credentials are read,
   * never replaced. Only a camera that was OFF is enabled here, and only that one is withdrawn.
   */
  isPublished?: () => boolean | undefined;
  /**
   * The full `rtsp://` URL the device itself reports — host, path, and the credentials it CURRENTLY
   * enforces (via the SDK's live P2P read, provoked by the publish switch). This is the only correct
   * credential source: the app reads the device's own pair rather than imposing one, so a NAS/NVR
   * already consuming the stream is never broken.
   */
  reportedUrl?: () => Promise<string | undefined>;
  /** No request for this long withdraws the publication. Default 5 minutes. */
  idleMs?: number;
  log?: (...args: unknown[]) => void;
  /** Seams for tests. */
  probe?: typeof describeStatus;
  wait?: (ms: number) => Promise<void>;
  now?: () => number;
}

/**
 * How long a camera keeps publishing after the LAST request for its URL — then a switch this app
 * turned on is withdrawn, cycling it off promptly once the stream is gone.
 *
 * Homey re-requests the URL every ~20 s while the native player is streaming (observed live), so the
 * grace only has to outlast a couple of those to never cut an active view; a minute clears that with
 * margin and turns the camera off about a minute after the tile closes rather than lingering for
 * five. A publication the app did NOT turn on is never withdrawn regardless — see `release`.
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
  private readonly opts: Required<Omit<RtspPublicationOptions, 'log' | 'isPublished' | 'reportedUrl'>> &
    Pick<RtspPublicationOptions, 'log' | 'isPublished' | 'reportedUrl'>;
  private published = false;
  /** Whether THIS app turned the switch on — so release() withdraws only what it published. */
  private ownsSwitch = false;
  /** The device-reported URL last confirmed serving — reused until it stops authenticating. */
  private adoptedUrl?: string;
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
   * LAN address that moved, or a path this app does not know. RTSP is the only live path, so the
   * caller leaves the tile without live video rather than hand Homey a URL that will not play.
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
    // A URL adopted earlier that still authenticates with its OWN embedded credentials is reused.
    if (this.adoptedUrl && (await this.servesWithOwnCreds(this.adoptedUrl))) return this.adoptedUrl;
    this.adoptedUrl = undefined;

    // Enable the publish switch if it is off — a camera that is not publishing cannot be streamed,
    // and turning the switch on is what starts it (and, on demand, what makes the station push its
    // URL). This NEVER writes credentials: a NAS/NVR already consuming this stream keeps its pair.
    await this.enable();

    // Read the URL the DEVICE reports — host, path, and the credentials it currently enforces. This
    // is the only correct source: the app does not impose credentials, it reads the device's own.
    // The read is retried across the propagation/warm-up window.
    for (let attempt = Math.ceil(READY_TIMEOUT_MS / READY_POLL_MS); attempt > 0; attempt--) {
      const reported = await this.opts.reportedUrl?.();
      if (reported && (await this.servesWithOwnCreds(reported))) {
        this.adoptedUrl = reported;
        this.log('serving the device-reported RTSP URL, with the credentials the device enforces');
        return reported;
      }
      if (attempt > 1) await this.opts.wait(READY_POLL_MS);
    }

    // No readable URL — the app will not invent credentials, so there is nothing safe to serve, and
    // RTSP is the only live path there is. The tile simply has no live video until the camera reports
    // one.
    this.log('could not read the device RTSP URL (no live report and no served fallback); no live video');
    await this.release();
    return undefined;
  }

  /** Whether a full rtsp:// URL serves a 200 with its OWN embedded credentials. */
  private async servesWithOwnCreds(url: string): Promise<boolean> {
    try {
      const u = new URL(url);
      const port = u.port ? Number(u.port) : RTSP_PORT;
      const creds = u.username
        ? { username: decodeURIComponent(u.username), password: decodeURIComponent(u.password) }
        : undefined;
      const status = await this.opts.probe(u.hostname, u.pathname, { port, credentials: creds });
      // 200 means the embedded credentials authenticated (or the server is open). A URL with no
      // credentials that a server merely challenges (401) is not usable — only a real 200 counts.
      return status === 200;
    } catch {
      return false;
    }
  }

  /**
   * Turn the publish switch on when it is off — and ONLY the switch, never the credentials.
   *
   * The switch and the credentials are separate device commands. Enabling a camera that was not
   * publishing is required to stream it at all; a camera the vendor app (or a NAS setup) already
   * turned on is left exactly as it is — its switch untouched, its credentials untouched, and its
   * publication not withdrawn on idle, because it is not this app's to end.
   */
  private async enable(): Promise<void> {
    if (this.published) return;
    if (this.opts.isPublished?.() !== true) {
      await this.opts.rtsp.publish();
      this.ownsSwitch = true;
    }
    this.published = true;
    this.log(this.ownsSwitch ? 'published' : 'already published on the device; reading its URL');
  }

  /** Withdraw now. Called on idle, and when the device goes away. */
  async release(): Promise<void> {
    this.disarm();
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
