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

import { CommandResultError } from '@mega-yfue/eufy-sdk';
import { RTSP_PORT, describeStatus } from './rtsp.js';
import { withTimeout, type TimeoutClock } from './with-timeout.js';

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
   * When the reading {@link RtspPublicationOptions.isPublished} answers was taken, when the caller can
   * date it — `undefined` where it cannot.
   *
   * Needed only to tell a withdrawal that did not take from one that has simply not been reported yet,
   * and that distinction is the difference between a camera that cycles off and one that publishes for
   * ever. The reading on hand at withdraw time is usually the one the STATION PUSHED WHEN IT STARTED
   * THE STREAM a minute earlier: on a HomeBase the publish switch is announced when the stream comes
   * up and then sits in the SDK's cache with nothing to move it, so reading it back after a withdraw
   * re-reads the publication's own birth announcement and calls it proof the switch is stuck.
   *
   * A reading older than the withdraw is evidence about the publication, not about the withdrawal that
   * followed it — see {@link RtspPublication.stillPublishing}.
   */
  publishedReadingAt?: () => number | undefined;
  /**
   * Whether the CAMERA is switched on, or `undefined` where this device has no such switch.
   *
   * Distinct from the publish switch above: that one says whether the stream is being served, this one
   * says whether there is anything to serve. A camera whose power is off has no picture, so publishing
   * it starts an encoder over nothing — and on a battery camera the publish write is a P2P wake to do
   * it. `false` refuses before any of that.
   */
  isPowered?: () => boolean | undefined;
  /**
   * Told whenever this app's ownership of the publish switch changes, so the caller can persist it.
   *
   * Ownership decides who withdraws, and it cannot live only in this object: the app is killed and
   * restarted routinely, and a switch turned on just before that is left on with nobody believing it
   * is theirs. Worse, the device then REPORTS itself published, so the next run reads its own leftover
   * publication as somebody else's and refuses to touch it — on for good, draining a battery.
   */
  onOwnership?: (owned: boolean) => void;
  /**
   * The full `rtsp://` URL the device itself reports — host, path, and the credentials it CURRENTLY
   * enforces (via the SDK's live P2P read, provoked by the publish switch). This is the only correct
   * credential source: the app reads the device's own pair rather than imposing one, so a NAS/NVR
   * already consuming the stream is never broken.
   */
  reportedUrl?: () => Promise<string | undefined>;
  /** The camera's model and what serves its stream, for the log. No serials or addresses. */
  describeDevice?: () => string;
  /**
   * Whether a viewer is connected to the stream right now, or `undefined` where nothing can tell.
   *
   * Homey asks for the URL once per view and then pulls the stream on its own connection, so a request
   * is not a heartbeat. While this answers `true` the publication counts as requested, and its idle
   * window runs from the moment the last viewer left rather than from the last ask.
   */
  isWatched?: () => boolean | undefined;
  /** Told when the reported URL answered 404 for the whole readiness window: the station is up, the stream is not. */
  onNotServed?: () => void;
  /** Whether the device can be reached at all. `false` stops the withdraw retries: nothing sent would arrive. */
  isReachable?: () => boolean | undefined;
  /** No request, and no viewer, for this long withdraws the publication. Default one minute. */
  idleMs?: number;
  /**
   * How long any single SDK operation — publish, withdraw, or the device-URL read — may run before it
   * is abandoned. An unbounded P2P command to a camera that never finishes connecting is exactly what
   * left a switch on all night: {@link resolve} could not complete, so it never withdrew. Default 20s.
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
 * Homey asks for the URL once per view and does not ask again while the stream plays, so a request
 * alone would cut an active view a minute in; the window is held open by a connected viewer where
 * {@link RtspPublicationOptions.isWatched} can see one, and counts from when they leave. A publication
 * the app did NOT turn on is never withdrawn regardless — see `release`.
 */
const DEFAULT_IDLE_MS = 60_000;

/**
 * How many times a withdrawal is checked against the device, and how long apart.
 *
 * A withdraw that the SDK accepts is not a switch that went off: the write is a P2P command and the
 * device acts on it on its own schedule. Since a station serves ONE camera at a time, a publication
 * that survives its withdrawal holds that slot against every other path — including the local pull the
 * app falls back to. Checking turns "we sent it" into "it is off".
 */
const WITHDRAW_CONFIRMATIONS = 3;
const WITHDRAW_CONFIRM_SPACING_MS = 1_500;

/**
 * How long the confirming `DESCRIBE` waits. Short on purpose, and nothing like the readiness probe's.
 *
 * This asks a server that was answering a moment ago whether it still is: a station still serving
 * replies in milliseconds and one that has stopped refuses the connection just as fast, so the only
 * thing a longer wait buys is three of them back to back against a station that has gone off the LAN
 * entirely — and "the station is unreachable" is not an answer this can use either way.
 */
const WITHDRAW_PROBE_MS = 1_500;

/**
 * When a withdrawal that did not take is sent again, and how many times.
 *
 * A stuck publication used to wait for "the next attach", and the next attach is exactly what is not
 * coming: the publication went idle BECAUSE the last viewer closed the tile, so the traffic the
 * retries were meant to ride on is the traffic that stopped. A camera left encoding then stays that
 * way until somebody happens to open it again — which on a battery model is the flat cell this whole
 * file exists to prevent, and on a HomeBase is its one serving slot held against every other camera.
 *
 * So the retries are scheduled rather than hitched to a viewer, and they are spaced rather than swept:
 * a sweeper retrying every twenty seconds is a P2P command to a battery camera every twenty seconds,
 * which is the disease and not the cure. Three tries across half an hour cost four commands in total
 * and cover what a stuck switch actually is — a device that was busy, waking, or mid-reboot when the
 * first one arrived. After that it stays OWNED but unattended: the next attach still withdraws it, and
 * the store-backed `reclaim` still catches one left on across a restart.
 */
const WITHDRAW_RETRY_DELAYS_MS = [60_000, 5 * 60_000, 20 * 60_000];

/** eufy's result code for a command from an account the device does not accept (`INVALID_ACCOUNT` in its app). */
const INVALID_ACCOUNT = -104;

/** The code a device refused a command with; `undefined` for any other failure, an unanswered command included. */
const refusalCode = (err: unknown): number | undefined => (err instanceof CommandResultError ? err.code : undefined);

/**
 * How long to wait for a freshly published camera to start serving.
 *
 * Publishing is a param write the station acts on asynchronously — `DESCRIBE` answers 404 until the
 * server is up. Measured on a HomeBase this is well under a second, but a battery camera has to wake
 * first, so the window is generous and the poll is cheap.
 */
const READY_TIMEOUT_MS = 15_000;
const READY_POLL_MS = 250;

/**
 * How many times the DEVICE-REPORTED URL is read before giving up on this resolve.
 *
 * The readiness window above is polled with `DESCRIBE`, which is a LAN round-trip and genuinely cheap.
 * The reported-URL read is not: it is a P2P command, and P2P crypto runs on libuv's threadpool, which
 * is where this app's resident memory comes from (docs/investigations/malloc-arenas.md). Reading it
 * once per readiness poll — twenty times per resolve, per camera, repeated every idle cycle — was
 * measured as a steady stream of those on a Homey Pro 2026 that then died on the memory limit.
 *
 * So the read is retried only for the reason retrying could help: a camera THIS APP just published has
 * not necessarily told the station its URL yet. A camera that was already publishing has, or does not
 * report one at all, and asking a second time is asking the same question.
 */
const URL_READ_ATTEMPTS = 3;

/**
 * How many reported URLs are waited on before giving up. The credentials regenerate on every publish, so
 * a URL that never serves can be the previous publication's, and one more read gets the current one. A 404
 * is not about credentials, so that answer is not waited on twice.
 */
const URLS_TRIED = 2;

/** Spacing between reported-URL reads, when there is more than one. */
const URL_READ_SPACING_MS = 2_000;

/**
 * How long a camera is left alone after its first failure. Short, because one failed start is usually a
 * battery camera that woke late, and the viewer who met it tries again within the minute.
 */
const FIRST_BACKOFF_MS = 30_000;

/**
 * How long a camera that produced no URL twice in a row is left alone before the whole resolve is tried again.
 *
 * Homey asks for a URL far more often than a camera changes its mind about having one, and every ask
 * that got through ran a publish plus a P2P read. Answering "still no" from memory costs nothing, and
 * the cases that would change the answer — a camera coming back online, a station rebooting — take far
 * longer than this to happen.
 */
const NO_URL_BACKOFF_MS = 5 * 60_000;

/**
 * The ceiling that back-off climbs to, and why it climbs at all.
 *
 * A flat five minutes is right for the camera that is briefly out of touch and wrong for the one
 * whose station never reports a URL at all — a HomeBase that does not push it and has no recording to
 * read it from. That camera answers "no URL" every time, and a fixed window asks it again twelve
 * times an hour, forever: two hundred and eighty-eight P2P wakes a day, each one a publish, up to
 * three P2P reads and a withdraw. On a battery camera that is the drain on its own, with or without a
 * switch that sticks.
 *
 * So each failure after the second doubles the wait, up to an hour. The first costs only
 * {@link FIRST_BACKOFF_MS}, so a camera that is merely late is picked up promptly; a camera that has
 * nothing to report settles at a couple of dozen attempts a day. The streak resets the moment one
 * resolve serves a URL — see {@link RtspPublication.noUrlStreak}.
 */
const NO_URL_BACKOFF_MAX_MS = 60 * 60_000;

/** How long any single SDK operation may run before it is abandoned. See {@link RtspPublicationOptions.opTimeoutMs}. */
const DEFAULT_OP_TIMEOUT_MS = 20_000;

/** An SDK operation that outran its bound: it may still have taken effect, only its answer is missing. */
class OpTimeout extends Error {}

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
  private readonly opts: Required<
    Omit<
      RtspPublicationOptions,
      'log' | 'isPublished' | 'publishedReadingAt' | 'isPowered' | 'reportedUrl' | 'describeDevice' | 'onOwnership' | 'onNotServed' | 'isWatched' | 'isReachable'
    >
  > &
    Pick<
      RtspPublicationOptions,
      'log' | 'isPublished' | 'publishedReadingAt' | 'isPowered' | 'reportedUrl' | 'describeDevice' | 'onOwnership' | 'onNotServed' | 'isWatched' | 'isReachable'
    >;
  private published = false;
  /** Whether THIS app turned the switch on — so release() withdraws only what it published. */
  private ownsSwitch = false;

  /** Set when a publication was found already on. See {@link RtspPublication.isForeign}. */
  private foreign = false;
  /** The device-reported URL last confirmed serving — reused until it stops authenticating. */
  private adoptedUrl?: string;
  private lastRequestAt = 0;
  /** When a camera that produced no URL may be asked again. See {@link NO_URL_BACKOFF_MS}. */
  private retryNoUrlAt = 0;
  /** Consecutive resolves that produced no URL, which is what lengthens the wait between them. */
  private noUrlStreak = 0;
  /** What the last `DESCRIBE` was answered with, for the log: `undefined` is no answer at all. */
  private lastStatus?: number;
  private sweeper?: ReturnType<typeof setInterval>;
  /** A pending re-send of a withdraw the device did not act on, and how many have gone already. */
  private retry?: unknown;
  private withdrawRetries = 0;
  /** When this app last sent a withdraw, which dates every publish reading older than it as stale. */
  private withdrewAt = 0;
  /**
   * Whether the device's "published" reading is known to be stale: set when a withdraw of this app's
   * was confirmed while the reading did not say unpublished, cleared when a view finds it saying
   * unpublished.
   *
   * A reading's date is not when the device changed it. A refresh of the device record re-stamps every
   * value it carries, unchanged ones included, and the record keeps saying "published" after the
   * camera has stopped — so after a confirmed withdraw a "published" reading can arrive dated later
   * than the withdraw and still be the old one. Read as somebody else's publication, the next view
   * leaves the camera publishing for good. Until a view has found the reading saying "unpublished", a
   * "published" one is not evidence of anybody else's publication, and this app owns what it serves.
   * A publication somebody else turns on after this app's withdraw, with no view in between, is
   * therefore owned here and withdrawn at its idle window.
   */
  private staleOn = false;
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
      () => new OpTimeout(`rtsp ${label} timed out after ${this.opts.opTimeoutMs} ms`),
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
    // A camera that is switched OFF is not published, and this is deliberately the FIRST thing here.
    // Nothing is armed, so no sweeper runs for a publication that was never made; and `lastRequestAt`
    // does not move, so being asked while off never reads as interest that could hold a publication
    // open. Only an explicit `false` refuses — a device with no power switch reports `undefined` and
    // is served as before.
    if (this.opts.isPowered?.() === false) {
      this.log('the camera is switched off; not publishing');
      return undefined;
    }
    this.lastRequestAt = this.opts.now();
    await this.clearing;
    // A camera that answered "no URL" recently is answered from memory, without publishing it or
    // reading it over P2P again. Nothing is armed either: there is no publication to time out.
    if (this.opts.now() < this.retryNoUrlAt) return undefined;
    // A viewer is back: a timer waiting to re-send a withdraw must not fire into their stream, and
    // the sweeper below owns the idle window from here.
    this.cancelWithdrawRetry();
    this.withdrawRetries = 0;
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
      // A URL adopted earlier that still authenticates with its OWN embedded credentials is reused.
      if (this.adoptedUrl && (await this.servesWithOwnCreds(this.adoptedUrl))) return this.adoptedUrl;
      this.adoptedUrl = undefined;

      // Enable the publish switch if it is off — a camera that is not publishing cannot be streamed,
      // and turning the switch on is what starts it (and, on demand, what makes the station push its
      // URL). This NEVER writes credentials: a NAS/NVR already consuming this stream keeps its pair.
      //
      // The URL read starts WITH the publish: the station pushes its URL as soon as the stream starts, and
      // a read begun after the publish's answer has missed that push and waits for another. Whichever
      // comes first moves this on, so a URL in hand never waits for an answer that went missing.
      const startedAt = this.opts.now();
      const publishing = this.enable();
      let early: Promise<string | undefined> | undefined = this.opts.reportedUrl?.() ?? Promise.resolve(undefined);
      await Promise.race([publishing, early.then((url) => (url ? undefined : publishing), () => publishing)]);
      publishing.catch((err: unknown) => this.log('the publish failed after the camera reported its URL', err));

      // Read the URL the DEVICE reports — host, path, and the credentials it currently enforces. This
      // is the only correct source: the app does not impose credentials, it reads the device's own.
      // Each read is time-bounded so a P2P read that never returns cannot stall the whole resolve
      // (which would leave the switch on), and there are few of them — see URL_READ_ATTEMPTS.
      const attempts = this.ownsSwitch ? URL_READ_ATTEMPTS : 1;
      let tried = 0;
      for (let attempt = 1; attempt <= attempts; attempt++) {
        const reported = await this.bounded(
          early ?? this.opts.reportedUrl?.() ?? Promise.resolve(undefined),
          'read device URL',
        );
        early = undefined;
        if (reported) {
          // The server behind a freshly published camera comes up asynchronously, so the WAIT happens
          // here, on the cheap LAN probe, rather than by asking the station over P2P again.
          if (await this.servesWithin(reported)) {
            this.adoptedUrl = reported;
            this.retryNoUrlAt = 0;
            this.noUrlStreak = 0;
            this.log(
              `serving the device-reported RTSP URL, with the credentials the device enforces (${this.opts.now() - startedAt} ms after the view opened)`,
            );
            return reported;
          }
          this.log(
            `the reported RTSP URL never served (${this.opts.describeDevice?.() ?? 'unknown device'}, ` +
              `path ${new URL(reported).pathname}, last answer: ${this.lastStatus ?? 'none'})`,
          );
          tried += 1;
          if (this.lastStatus === 404) {
            this.opts.onNotServed?.();
            break;
          }
          if (tried === URLS_TRIED) break;
        }
        if (attempt < attempts) await this.opts.wait(URL_READ_SPACING_MS);
      }

      // No usable URL — the app will not invent credentials, so there is nothing safe to serve, and
      // RTSP is the only live path there is. The tile simply has no live video until the camera reports
      // one.
      this.log(
        tried
          ? 'the camera reported an RTSP URL but did not serve it; no live video'
          : 'could not read the device RTSP URL (no live report and no served fallback); no live video',
      );
      this.backOff();
      await this.release();
      return undefined;
    } catch (err) {
      // Any failure — a publish or URL read that ran past its bound, or a rejected command — must still
      // turn the camera off. This is the overnight battery-drain fix: the switch may already have gone
      // on (or the SDK reports it on) even when the command never resolved, so nothing may withdraw it
      // unless this does. `release` only acts on a switch this app owns.
      this.log('could not establish RTSP; withdrawing', err);
      this.backOff();
      await this.release();
      return undefined;
    }
  }

  /**
   * Put this camera out of reach for a while, longer each time it fails in a row.
   *
   * See {@link NO_URL_BACKOFF_MAX_MS}: the point is the camera whose station will never report a URL,
   * which under a fixed window is woken all day to be asked a question it has already answered.
   */
  private backOff(): void {
    this.noUrlStreak += 1;
    const wait =
      this.noUrlStreak === 1
        ? FIRST_BACKOFF_MS
        : Math.min(NO_URL_BACKOFF_MAX_MS, NO_URL_BACKOFF_MS * 2 ** (this.noUrlStreak - 2));
    this.retryNoUrlAt = this.opts.now() + wait;
    this.log(`not asking this camera again for ${Math.round(wait / 1000)} s`);
  }

  /**
   * Wait for a URL to start serving, across the readiness window.
   *
   * Publishing is a param write the station acts on asynchronously, so `DESCRIBE` answers 404 until the
   * server is up. This is the loop that absorbs that wait, and it is the right one to spin in: a
   * `DESCRIBE` is one LAN round-trip to the station, where re-reading the URL is a P2P command.
   */
  private async servesWithin(url: string): Promise<boolean> {
    for (let attempt = Math.ceil(READY_TIMEOUT_MS / READY_POLL_MS); attempt > 0; attempt--) {
      if (await this.servesWithOwnCreds(url)) return true;
      if (attempt > 1) await this.opts.wait(READY_POLL_MS);
    }
    return false;
  }

  /** Whether a full rtsp:// URL serves a 200 with its OWN embedded credentials. */
  private async servesWithOwnCreds(url: string, timeoutMs?: number): Promise<boolean> {
    try {
      const u = new URL(url);
      const port = u.port ? Number(u.port) : RTSP_PORT;
      const creds = u.username
        ? { username: decodeURIComponent(u.username), password: decodeURIComponent(u.password) }
        : undefined;
      const status = await this.opts.probe(u.hostname, u.pathname, {
        port,
        credentials: creds,
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
      });
      this.lastStatus = status;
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
    this.accountRefused = false;
    // A switch this app owns is sent again: its last withdraw may have worked without being confirmed, and a
    // HomeBase camera started by the URL read alone switches to 4K, which not every player follows.
    if (this.published && !this.ownsSwitch) return;
    // Dated against this app's own last withdraw: a reading older than that is the announcement of the
    // publication that withdraw ended, and reading it as a NAS's is how a camera acquires a
    // publication nobody will turn off. Anything that really did publish since was announced since.
    if (this.opts.isPublished?.() === false) this.staleOn = false;
    const mustPublish = this.ownsSwitch || this.staleOn || this.reportsPublished(this.withdrewAt) !== true;
    // Claim ownership and mark published BEFORE the write. A publish that hangs or times out may still
    // have turned the camera on — the overnight battery-drain case — so `release` has to know there is
    // a switch of ours to withdraw. Withdrawing one that never actually went on is harmless. The old
    // order set these only AFTER the await, so a hung publish owned nothing and was never turned off.
    this.published = true;
    if (mustPublish) {
      const ownedBefore = this.ownsSwitch;
      this.ownsSwitch = true;
      this.opts.onOwnership?.(true);
      // A publish with no answer is not a publish that failed: a station whose replies go missing still
      // turns the stream on. The URL read and its DESCRIBE below say which it was, and a camera that
      // turns out not to serve is withdrawn there as before.
      await this.bounded(this.opts.rtsp.publish(), 'publish').catch((err: unknown) => {
        const code = refusalCode(err);
        this.accountRefused = code === INVALID_ACCOUNT;
        // Refused outright, so this app turned nothing on. An earlier publish of its own may still be on.
        if (code !== undefined && !ownedBefore) {
          this.published = false;
          this.ownsSwitch = false;
          this.opts.onOwnership?.(false);
        }
        if (!(err instanceof OpTimeout)) throw err;
        this.log('no answer to the publish; checking whether the camera is serving anyway');
      });
    } else {
      this.foreign = true;
    }
    this.log(this.ownsSwitch ? 'published' : 'already published on the device; reading its URL');
  }

  /** Whether the last publish was refused because of the eufy account this app is signed in with. */
  accountRefused = false;

  /** Let the next {@link url} ask a camera that produced no URL right away. */
  clearBackOff(): void {
    this.retryNoUrlAt = 0;
    this.noUrlStreak = 0;
    // An attempt still running backs off when it fails, so the next one waits for it and clears that too.
    this.clearing = this.resolving?.then(() => this.clearBackOff());
  }

  private clearing?: Promise<void>;

  /** Withdraw now. Called on idle, and when the device goes away. */
  async release(): Promise<void> {
    this.disarm();
    if (!this.published) return;
    this.published = false;
    if (!this.ownsSwitch) return; // the switch was already on when we attached — not ours to turn off
    try {
      const sentAt = this.opts.now();
      this.withdrewAt = sentAt;
      await this.bounded(this.opts.rtsp.withdraw(), 'withdraw');
      if (await this.confirmWithdrawn(sentAt)) {
        this.ownsSwitch = false;
        this.withdrawRetries = 0;
        return;
      }
    } catch (err) {
      // Worth saying, not worth throwing: the caller is usually on its way out anyway, and the
      // station drops the publication when the camera next reports in.
      this.log('withdraw failed', err);
    }
    // A WITHDRAWAL THAT DID NOT TAKE LEAVES THE PUBLICATION OURS, and this is the line the drain
    // came down to: ownership used to be dropped before the withdraw was even sent, so a camera
    // that kept reporting itself published was read as somebody else's on the very next attach
    // (`enable` sees a switch that is on, marks it foreign, and `release` then refuses to touch a
    // publication that is not the app's). The camera encodes from then on with nothing in the
    // process willing to stop it — which is a flat cell inside a day on a battery model.
    //
    // Restoring both flags is what the "it stays owned here" line below has always promised: the
    // next attach publishes it again as ours, and the next idle window sends the withdraw again.
    this.published = true;
    // And the retry goes on a timer rather than waiting for that attach, because the attach may never
    // come: the tile that published this camera is closed, which is how it came to be idle at all.
    this.scheduleWithdrawRetry();
  }

  /**
   * Send the withdraw again later, a few times, for a switch that did not go off.
   *
   * Skipped while somebody is watching: a viewer who came back between the failed withdrawal and the
   * timer is holding the publication open on purpose, and their own idle window releases it. The
   * schedule and the reason it is a schedule are in {@link WITHDRAW_RETRY_DELAYS_MS}.
   */
  private scheduleWithdrawRetry(): void {
    if (this.opts.isReachable?.() === false) {
      this.log('the device is unreachable; not retrying the withdraw — the next attach or restart sends it');
      return;
    }
    const delay = WITHDRAW_RETRY_DELAYS_MS[this.withdrawRetries];
    if (delay === undefined) {
      this.log(
        'the publication is still on after every retry; leaving it owned and unattended — the next ' +
          'attach withdraws it again, as does a restart',
      );
      return;
    }
    this.withdrawRetries += 1;
    this.log(`sending the withdraw again in ${Math.round(delay / 60_000)} min`);
    this.retry = this.opts.clock.setTimeout(() => {
      this.retry = undefined;
      if (this.recentlyWanted()) return void this.scheduleWithdrawRetry();
      void this.release();
    }, delay);
  }

  private cancelWithdrawRetry(): void {
    if (this.retry === undefined) return;
    this.opts.clock.clearTimeout(this.retry);
    this.retry = undefined;
  }

  /**
   * Say whether the switch actually went off, rather than that a withdrawal was sent.
   *
   * The device is the authority, and it lags the write, so it is asked a few times before the answer
   * is believed. A publication that outlives its withdrawal is worth a loud line: it holds the
   * station's single serving slot, and the next thing to want that slot is usually the local pull this
   * app falls back to.
   *
   * Returns whether the switch can be let go of — only when the camera is confirmed off. `false` means
   * it is still publishing, or that nothing says either way, and {@link release} then keeps it owned
   * so the next attempt is still this app's to make.
   *
   * "Nothing says either way" is `undefined` from {@link stillPublishing}: a station not reachable
   * yet, or a camera with no served URL and no reading taken since the withdraw. It is not "off". A
   * withdraw sent before the station's session is up goes nowhere, and the camera then reports
   * itself published — with ownership dropped, that report reads as somebody else's publication,
   * which is never withdrawn. Kept owned, the retry schedule and the next restart withdraw it again;
   * withdrawing a camera that is already off is harmless.
   */
  private async confirmWithdrawn(sentAt: number): Promise<boolean> {
    let last: boolean | undefined;
    for (let attempt = 1; attempt <= WITHDRAW_CONFIRMATIONS; attempt++) {
      last = await this.stillPublishing(sentAt);
      if (last === false) {
        this.staleOn = this.opts.isPublished?.() !== false;
        this.opts.onOwnership?.(false);
        this.log('withdrawn');
        return true;
      }
      if (attempt < WITHDRAW_CONFIRMATIONS) await this.opts.wait(WITHDRAW_CONFIRM_SPACING_MS);
    }
    this.log(
      last === undefined
        ? 'withdraw sent, but nothing confirms the camera stopped publishing — it stays owned here, so ' +
            'the withdraw is sent again rather than the publication being read as somebody else\'s'
        : 'withdraw sent, but this camera is still publishing — it stays owned here, so the withdraw is ' +
            'sent again rather than the publication being read as somebody else\'s',
    );
    return false;
  }

  /**
   * Whether the camera is STILL publishing now that a withdraw has gone out — `undefined` when
   * nothing available says either way.
   *
   * Two sources, asked in the order of what they actually know:
   *
   * - **The stream itself.** The RTSP server runs only while the publication does, so a `DESCRIBE`
   *   on the address just served answers the present tense: still answering is still published, and
   *   gone is withdrawn. One LAN round-trip, and nothing asked of the camera.
   * - **The device's reported switch**, but only a reading taken after the withdraw was sent. THIS IS
   *   THE FIX FOR A CAMERA THAT NEVER CYCLED OFF: the reading usually on hand is the one the station
   *   pushed when it STARTED the stream a minute earlier, and re-reading a publication's own birth
   *   announcement after killing it says nothing except that it was once born. Read as proof the
   *   switch was stuck, it kept every publication owned-but-unconfirmed for ever — the withdraw always
   *   "did not take", however cleanly the camera had gone off.
   *
   * A caller that cannot date its reading is believed as before, since a reading that may be current
   * is better than no opinion at all.
   */
  private async stillPublishing(sentAt: number): Promise<boolean | undefined> {
    const reading = this.reportsPublished(sentAt);
    if (this.adoptedUrl) {
      if (await this.servesWithOwnCreds(this.adoptedUrl, WITHDRAW_PROBE_MS)) return true;
      return reading === true;
    }
    return reading;
  }

  /**
   * The device's publish reading, with one taken BEFORE `since` discarded as the stale thing it is.
   *
   * The publish switch is announced when the station starts a stream and then nothing moves it, so a
   * reading is only as good as its date. Discarded, it answers `undefined` — "nothing to go on" —
   * which every caller already treats as the safe answer: publish it and own it, rather than leave a
   * switch nobody will admit to on.
   */
  private reportsPublished(since: number): boolean | undefined {
    const reading = this.opts.isPublished?.();
    if (reading !== true) return reading;
    const readAt = this.opts.publishedReadingAt?.();
    return readAt !== undefined && readAt < since ? undefined : true;
  }

  /**
   * Withdraw a publication this app turned on in a previous life and never confirmed off.
   *
   * The switch survives a restart; the object that knew whose it was does not. Without this the app
   * reads its own leftover publication as foreign on the next run and leaves it on for good.
   */
  async reclaim(): Promise<void> {
    this.log('this app left a publication on before it restarted; withdrawing it');
    this.published = true;
    this.ownsSwitch = true;
    await this.release();
  }

  /** Whether this camera is publishing right now. */
  get isPublished(): boolean {
    return this.published;
  }

  /** Whether this app turned the switch on, and so may turn it off. */
  get isOwned(): boolean {
    return this.ownsSwitch;
  }

  /**
   * Whether the publication in force was turned on by something other than this app.
   *
   * Sticky, because it explains a symptom long after the fact: this app never withdraws a switch it
   * did not set (a NAS recording is not its to end), so a foreign publication holds the station's one
   * slot indefinitely — and that is what a local pull refused with "already serving" runs into.
   */
  get isForeign(): boolean {
    return this.foreign;
  }

  private arm(): void {
    if (this.sweeper) return;
    this.sweeper = setInterval(() => void this.sweep(), Math.max(1000, Math.floor(this.opts.idleMs / 3)));
    this.sweeper.unref?.();
  }

  private disarm(): void {
    this.cancelWithdrawRetry();
    if (!this.sweeper) return;
    clearInterval(this.sweeper);
    this.sweeper = undefined;
  }

  /**
   * Whether anybody wants this publication: a viewer connected now, or a request inside the idle
   * window. A connected viewer moves {@link lastRequestAt}, so the window counts from when they left.
   */
  private recentlyWanted(): boolean {
    if (this.opts.isWatched?.() === true) this.lastRequestAt = this.opts.now();
    return this.opts.now() - this.lastRequestAt < this.opts.idleMs;
  }

  private async sweep(): Promise<void> {
    if (!this.published) return void this.disarm();
    if (this.recentlyWanted()) return;
    this.log('idle');
    await this.release();
  }
}
