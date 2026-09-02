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
   * `undefined` when it has not reported. Read at publish time so a publication someone else turned
   * on (the vendor app, a NAS setup) is adopted rather than re-written — and never withdrawn on
   * their behalf.
   */
  isPublished?: () => boolean | undefined;
  /**
   * The complete `rtsp://` URL the device itself reported (the vendor app's NAS link — host, path,
   * and the device's OWN embedded credentials). When the device says it is publishing, this is
   * played verbatim: adopting a running stream must not write anything, least of all this app's
   * credentials over the pair inside the link the user can see.
   */
  reportedUrl?: () => Promise<string | undefined>;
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

/** The credentials embedded in an rtsp:// URL, or `undefined` when it carries none. */
function urlCredentials(u: URL): RtspCredentials | undefined {
  if (!u.username) return undefined;
  return { username: decodeURIComponent(u.username), password: decodeURIComponent(u.password) };
}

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
  private readonly opts: Required<Omit<RtspPublicationOptions, 'log' | 'path' | 'pathHint' | 'isPublished' | 'reportedUrl'>> &
    Pick<RtspPublicationOptions, 'log' | 'path' | 'pathHint' | 'isPublished' | 'reportedUrl'>;
  /** The address that last answered a DESCRIBE. Re-verified, not trusted, on the next request. */
  private endpoint?: { host: string; path: string; port: number };
  private published = false;
  /** The device reported the switch already ON when this publication attached — see publish(). */
  private adopted = false;
  /** The device-reported URL adopted verbatim — served as-is, with the device's own credentials. */
  private adoptedUrl?: string;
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
    if (this.adoptedUrl) {
      const u = new URL(this.adoptedUrl);
      const port = u.port ? Number(u.port) : RTSP_PORT;
      if ((await this.opts.probe(u.hostname, u.pathname, { port, credentials: urlCredentials(u) })) === 200)
        return this.adoptedUrl;
      // The adopted stream went away; fall through and resolve from scratch like anything else.
      this.adoptedUrl = undefined;
      this.adopted = false;
      this.published = false;
    }
    const known = this.endpoint;
    if (known && isServed(await this.opts.probe(known.host, known.path, { port: known.port }))) {
      return rtspUrl(known.host, known.path, this.opts.credentials, known.port);
    }
    /** The device's claim was checked and found wanting — the owned flow must not re-adopt it. */
    let rejectedReported = false;
    // Either nothing published yet, or the address moved. Both are re-resolved from scratch: a
    // remembered host that stopped answering is exactly the stale-DHCP case.
    this.endpoint = undefined;

    // A stream the DEVICE says is running is adopted wholesale: its own reported URL — host, path
    // and the device's embedded credentials — verified with one DESCRIBE and handed over untouched.
    // No credential write, no switch write: writing this app's credentials over a vendor-app
    // publication is exactly the touch that can cycle the server out from under the link the user
    // is looking at (observed as ECONNREFUSED on the very host/port/path the vendor app displays).
    if (this.opts.isPublished?.() === true) {
      const reported = await this.opts.reportedUrl?.();
      if (reported) {
        try {
          const u = new URL(reported);
          const port = u.port ? Number(u.port) : RTSP_PORT;
          // Not `isServed` but a strict 200 WITH the URL's own embedded credentials: hardware
          // proved the record can carry a PREVIOUS cycle's pair for a stream that is otherwise
          // alive — the vendor app regenerates the credentials on every publish toggle and the
          // device does not report the new pair anywhere this app can read (cloud and realtime
          // both verified stale). A link that does not authenticate must not reach the player.
          const status = await this.opts.probe(u.hostname, u.pathname, { port, credentials: urlCredentials(u) });
          if (status === 200) {
            this.adopted = true;
            this.published = true;
            this.adoptedUrl = reported;
            this.log('adopted the device-reported stream, untouched');
            return reported;
          }
          this.log(
            status === 401
              ? 'the device-reported URL carries stale credentials (401 with them); publishing under this app instead'
              : 'the device-reported URL is not serving; publishing under this app instead',
          );
          rejectedReported = true;
        } catch {
          this.log('the device-reported URL could not be parsed; publishing under this app instead');
          rejectedReported = true;
        }
      }
    }

    // An address miss is retried once on the far side of the publish: the publish command travels
    // over the station's P2P session, opening one on demand if the station was idle — and a live
    // session is the best address source the resolver has (its socket peer). A camera that has no
    // address even then is withdrawn on the spot rather than left encoding for a URL that cannot
    // be built.
    let address = await this.opts.lanIp();
    // A rejected device claim (a reported URL that does not authenticate or serve) means the
    // adopt-without-writing branch inside publish() must not run either — the whole point of
    // falling through is to write credentials this app KNOWS and publish under them.
    if (rejectedReported) await this.publishOwned();
    else await this.publish();
    address ??= await this.opts.lanIp();
    if (!address) {
      this.log('no LAN address for the serving device — set one in the device settings to use RTSP');
      await this.release();
      return undefined;
    }
    // `host` or `host:port`, since a user supplying an address may be pointing at a forwarded one.
    const [host, port] = splitAddress(address);

    let path = await this.waitForPath(host, port);
    if (!path && this.adopted) {
      // The device REPORTED the switch as on, so the write was skipped — but nothing serves, which
      // is what a stale param looks like (a station that rebooted keeps the setting and drops the
      // server). Stop trusting the claim: write the switch, own the publication, probe again.
      this.log('the device claims it is publishing but nothing serves; re-writing the switch');
      await this.publishOwned();
      path = await this.waitForPath(host, port);
    }
    if (!path) return undefined; // waitForPath has already said what it found

    // Whether this app's own credentials authenticate is worth one more DESCRIBE: requireAuth is a
    // stored request the device may not honour (the SDK observed an endpoint storing credentials
    // and still serving open), and a device enforcing its OWN generated pair instead would hand the
    // player a challenge this app cannot answer — say so here rather than letting the tile fail mute.
    const withOurs = await this.opts.probe(host, path, { port, credentials: this.opts.credentials });
    if (withOurs !== 200) {
      this.log(
        `heads-up: a DESCRIBE with this app's credentials answered ${withOurs ?? 'nothing'} — the device may enforce its own pair, which it does not report`,
      );
    }

    

    this.endpoint = { host, path, port };
    return rtspUrl(host, path, this.opts.credentials, port);
  }

  /** Turn the publication on (once) — adopting a device-reported ON switch without any write. */
  private async publish(): Promise<void> {
    if (this.published) return;
    if (this.opts.isPublished?.() === true) {
      // The device itself reports the switch as already ON — the vendor app or a NAS setup turned
      // it on, and that publication is theirs: adopt the stream without writing ANYTHING (the
      // credential write is a write too), and never withdraw on their behalf (see release).
      this.adopted = true;
      this.published = true;
      this.log('already published on the device; adopting without touching the switch');
      return;
    }
    await this.publishOwned();
  }

  /** Store credentials (once) and write the publish switch: the flow where this app is the owner. */
  private async publishOwned(): Promise<void> {
    if (!this.authorised) {
      // Basic, not the vendor app's Digest default: the credentials reach Homey inside the URL and
      // nothing else, so the player has to be able to authenticate from URL credentials alone —
      // Basic is what every RTSP client does that with. Digest costs a challenge round-trip the
      // player may not answer, and the failure mode is a tile that never loads.
      //
      // What Basic gives up is real: the password is base64-encoded, not hashed, on every request,
      // so anyone watching this LAN segment can read it. It is a per-device credential for a stream
      // that same watcher could read anyway, on a link that is plain RTSP either way.
      //
      // Enforcement is topology-dependent regardless — a HomeBase-attached endpoint has been
      // observed storing credentials and still answering an unauthenticated DESCRIBE — so this is a
      // request, not a guarantee.
      await this.opts.rtsp.requireAuth(this.opts.credentials.username, this.opts.credentials.password, 'basic');
      this.authorised = true;
    }
    await this.opts.rtsp.publish();
    this.adopted = false;
    this.published = true;
    this.log('published');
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
    this.adoptedUrl = undefined;
    if (!this.published) return;
    this.published = false;
    if (this.adopted) {
      // Not this publication's switch to turn off: the device reported it already ON when adopted,
      // so someone else's recorder may be reading it.
      this.adopted = false;
      return;
    }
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
