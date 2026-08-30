/**
 * One HTTP listener serving live HLS and snapshots for every camera.
 *
 * One server, not one per camera: Homey Pro is memory-constrained and a listener per device is the
 * kind of thing that shows up as an app restart three weeks later.
 *
 * **Fetching the playlist is what starts the camera; going quiet is what stops it.** There is no
 * "streaming" flag to drift out of sync with reality — the same model `ha-eufy-sdk-bridge` settled
 * on. A session opens on the first playlist request and closes when nothing has asked for a segment
 * for `idleMs`, which is measured from the last REQUEST rather than from a timer started at open, so
 * a viewer who keeps watching keeps the camera awake and one who closes the tab does not.
 */

import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { HlsWindow } from './hls.js';
import { memorySuffix } from './memory.js';

/** What the app supplies per camera; the server never touches the SDK itself. */
export interface CameraSource {
  /**
   * Open the fragment feed. Each fragment is handed to `onFragment`; the returned function stops it
   * and releases the camera. The app wires this to the SDK's `recordFragments()`.
   */
  open(handlers: {
    onInit: (data: Buffer) => void;
    onFragment: (data: Buffer, duration: number) => void;
    /**
     * The feed ended of its own accord — the battery budget ran out, or the camera closed the
     * session. Distinct from `onError` because it is not a fault, and distinct from silence because
     * no further fragment is coming: without it the playlist would keep serving stale segments until
     * the idle sweep noticed.
     */
    onEnd: () => void;
    onError: (err: unknown) => void;
  }): Promise<() => Promise<void> | void>;
  /**
   * The retained push thumbnail. Free — no network, P2P or transcoding — so it is what a polling
   * caller like a dashboard widget gets.
   */
  snapshotStored?(): Promise<Buffer>;
  /**
   * A fresh still from a short live burst. Opens a media session and costs battery, so it is only
   * served when explicitly asked for with `?fresh=1`.
   */
  snapshotLive?(): Promise<Buffer>;
}

export interface MediaServerOptions {
  /** Resolve a serial to its source, or `undefined` when the device is not paired or not a camera. */
  resolve(sn: string): CameraSource | undefined;
  log?: (...args: unknown[]) => void;
  error?: (...args: unknown[]) => void;
  /** Idle window before a session is torn down. Default 30s — two or three missed segment polls. */
  idleMs?: number;
  /**
   * Most cameras streaming at once. A hard cap because each open session is a P2P session and a
   * muxer; the alternative is discovering the limit as an out-of-memory restart.
   */
  maxSessions?: number;
  /** Fragments retained per camera. */
  capacity?: number;
  /**
   * How long to hold a playlist request while the camera starts. Default {@link READY_TIMEOUT_MS}.
   *
   * Injectable because a test that never primes a camera would otherwise wait out the real window,
   * and because a host that knows its player's own timeout can align with it.
   */
  readyTimeoutMs?: number;
  /**
   * An unguessable first path segment every media URL must carry.
   *
   * The listener binds `0.0.0.0`, because on Homey Pro the player fetching the playlist is a phone
   * or a dashboard elsewhere on the network — loopback would serve nobody. That makes every camera
   * on the account reachable by anyone on the LAN who can guess a serial, and a serial is printed on
   * the device. The token closes that: it is minted per app run, never written to disk, and only
   * ever handed out through `mediaUrlFor` / `snapshotUrlFor`, so a URL stops working when the app
   * restarts and nothing on the wire is a stable target.
   *
   * Omitted in tests, where there is no LAN to defend against.
   */
  token?: string;
}

const DEFAULT_IDLE_MS = 30_000;

/**
 * How long a playlist request may be held while the camera starts.
 *
 * Measured on real cameras: five seconds for one already awake, twenty-five for a battery camera that
 * had to wake, negotiate P2P and reach a keyframe. Thirty gives the slow case room without holding a
 * request so long that the player's own timeout fires first.
 */
const READY_TIMEOUT_MS = 30_000;
const READY_POLL_MS = 250;

/**
 * Fragments held per camera.
 *
 * Three is the HLS minimum for a stable live playlist, and on a Homey the minimum is the right
 * number: every extra fragment is another two seconds of 1080p video resident for a late joiner who
 * usually is not coming. Both this app and the one it replaces have hit the platform's memory limit
 * when a stream starts, so the budget is spent where it is needed rather than on history.
 */
const DEFAULT_CAPACITY = 3;
const DEFAULT_MAX_SESSIONS = 2;

interface Session {
  window: HlsWindow;
  /** Fragments this session has received. Drives the periodic memory line; see `openOrTouch`. */
  fragments: number;
  /** When the camera was opened, so the log can say how long the first playlist took to serve. */
  openedAt: number;
  /** Whether a playlist has been served yet — the moment a stream becomes watchable. */
  served?: boolean;
  /**
   * Route kinds already logged for this session.
   *
   * A live player asks for a segment every couple of seconds, so logging each one would bury the log.
   * Logging the FIRST of each kind answers the question that matters — did the player come back for
   * the media after reading the playlist, or did it read the playlist and stop?
   */
  seen: Set<string>;
  close: () => Promise<void> | void;
  lastRequestAt: number;
  /**
   * Set by {@link MediaServer.stop} before it awaits the closer.
   *
   * A session can be stopped WHILE it is still opening, and then the closer it is about to be given
   * is the only thing that can tear the camera down — see the note in `openOrTouch`.
   */
  stopped?: boolean;
}

/** Route parse result. Exported for tests — URL shapes are worth pinning. */
export type Route =
  | { kind: 'playlist'; sn: string }
  | { kind: 'init'; sn: string }
  | { kind: 'segment'; sn: string; seq: number }
  | { kind: 'snapshot'; sn: string }
  | { kind: 'health' }
  | null;

/**
 * Parse a request path.
 *
 * A serial is restricted to the characters a serial actually uses, which also keeps `..` and encoded
 * separators out of anything that reaches `resolve()`.
 *
 * With a `token`, every route but `/healthz` must be prefixed with it — a path that is not is not a
 * route at all, so it answers 404 like any other unknown path rather than 403, which would confirm
 * to a scanner that it had found the right host.
 */
export function parseRoute(pathname: string, token?: string): Route {
  if (pathname === '/healthz') return { kind: 'health' };
  if (token !== undefined) {
    const slash = pathname.indexOf('/', 1);
    if (slash < 0 || !sameSecret(pathname.slice(1, slash), token)) return null;
    pathname = pathname.slice(slash);
  }
  const sn = '([A-Za-z0-9_-]{1,64})';
  let m = new RegExp(`^/live/${sn}/index\\.m3u8$`).exec(pathname);
  if (m?.[1]) return { kind: 'playlist', sn: m[1] };
  m = new RegExp(`^/live/${sn}/init\\.mp4$`).exec(pathname);
  if (m?.[1]) return { kind: 'init', sn: m[1] };
  m = new RegExp(`^/live/${sn}/(\\d{1,10})\\.m4s$`).exec(pathname);
  if (m?.[1] && m[2]) return { kind: 'segment', sn: m[1], seq: Number(m[2]) };
  m = new RegExp(`^/snapshot/${sn}\\.jpg$`).exec(pathname);
  if (m?.[1]) return { kind: 'snapshot', sn: m[1] };
  return null;
}

/** Compare a candidate against a secret without leaking its length or its first mismatch. */
function sameSecret(candidate: string, secret: string): boolean {
  const a = Buffer.from(candidate);
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

export class MediaServer {
  private readonly opts: Required<
    Pick<MediaServerOptions, 'idleMs' | 'maxSessions' | 'capacity' | 'readyTimeoutMs'>
  > &
    MediaServerOptions;
  private readonly sessions = new Map<string, Session>();
  private server?: Server;
  private sweeper?: ReturnType<typeof setInterval>;
  /** How many unrouted requests have been reported. See the note in `handle`. */
  private unrouted = 0;

  constructor(options: MediaServerOptions) {
    this.opts = {
      idleMs: options.idleMs ?? DEFAULT_IDLE_MS,
      maxSessions: options.maxSessions ?? DEFAULT_MAX_SESSIONS,
      capacity: options.capacity ?? DEFAULT_CAPACITY,
      readyTimeoutMs: options.readyTimeoutMs ?? READY_TIMEOUT_MS,
      ...options,
    };
  }

  private log(...args: unknown[]): void {
    this.opts.log?.('[media]', ...args);
  }



  private reportError(...args: unknown[]): void {
    this.opts.error?.('[media]', ...args);
  }

  /** Start listening. `port: 0` picks a free one, which is what tests use. */
  async listen(port = 0): Promise<number> {
    if (this.server) return this.address();
    const server = createServer((req, res) => {
      this.handle(req, res).catch((err: unknown) => {
        this.reportError('handler failed', err);
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '0.0.0.0', () => resolve());
    });
    this.server = server;
    // Sessions are closed by a sweep rather than a per-session timer, so one timer covers every
    // camera and nothing is left armed after a session is gone.
    this.sweeper = setInterval(() => void this.sweep(), Math.max(1000, Math.floor(this.opts.idleMs / 3)));
    this.sweeper.unref?.();
    this.log('listening on', this.address());
    return this.address();
  }

  /** What every media URL is rooted at: `""` without a token, `/<token>` with one. */
  get pathPrefix(): string {
    return this.opts.token === undefined ? '' : `/${this.opts.token}`;
  }

  address(): number {
    const addr = this.server?.address();
    return typeof addr === 'object' && addr ? addr.port : 0;
  }

  /** The number of cameras streaming right now. */
  get activeSessions(): number {
    return this.sessions.size;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const route = parseRoute(new URL(req.url ?? '/', 'http://localhost').pathname, this.opts.token);
    if (!route) {
      // Bounded, because an unrouted path is also what a LAN scanner produces and this must not
      // become a log flood. The first few are the valuable ones: if a player asks for something this
      // server does not serve — a different playlist name, a byte-range, a key — that is invisible
      // otherwise, and reads from the outside as "no video" with nothing to explain it.
      if (this.unrouted < 5) {
        this.unrouted += 1;
        this.reportError(`no route for ${req.method ?? 'GET'} ${req.url ?? '/'}`);
      }
      return void res.writeHead(404).end();
    }

    if (route.kind === 'health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return void res.end(JSON.stringify({ ok: true, streaming: [...this.sessions.keys()] }));
    }

    if (route.kind === 'snapshot') {
      const source = this.opts.resolve(route.sn);
      // A dashboard polls forever. Defaulting to the live burst would wake a battery camera every
      // refresh and flatten it in a day, so a fresh still has to be asked for.
      const fresh = new URL(req.url ?? '/', 'http://localhost').searchParams.get('fresh') === '1';
      const take = (fresh ? source?.snapshotLive : source?.snapshotStored) ?? source?.snapshotStored;
      if (!take) return void res.writeHead(404).end();
      try {
        const jpeg = await take();
        res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'no-store' });
        return void res.end(jpeg);
      } catch (err) {
        this.reportError('snapshot', route.sn, err);
        return void res.writeHead(503).end();
      }
    }

    const session = route.kind === 'playlist' ? await this.openOrTouch(route.sn) : this.touch(route.sn);
    if (!session) return void res.writeHead(route.kind === 'playlist' ? 503 : 404).end();

    if (route.kind === 'playlist') {
      // HOLD the request until the camera has produced something, rather than answering 503.
      //
      // 503 + Retry-After was wrong, and measurably so: a eufy camera takes between five and twenty-
      // five seconds to deliver its first fragment — it has to wake, negotiate P2P and reach a
      // keyframe — and Homey's player stopped asking BEFORE that in every recorded attempt. On one
      // run it gave up 0.4 s before the first fragment landed. The session then sat there, streaming
      // to nobody, until the idle sweep closed it. From the outside: no video, no error, twice.
      //
      // A held request is what an HLS origin does for a stream that is starting, and it converts a
      // race the player usually loses into a wait it always wins.
      const ready = await this.awaitReady(route.sn, session);
      session.lastRequestAt = Date.now(); // measured from the ANSWER, not from when it was asked
      if (!ready) {
        res.writeHead(503, { 'retry-after': '1' });
        return void res.end();
      }
      if (!session.served) {
        session.served = true;
        this.log(`serving ${route.sn} after ${Math.round((Date.now() - session.openedAt) / 100) / 10}s`);
      }
      const body = session.window.playlist(`${this.pathPrefix}/live/${route.sn}`);
      this.first(session, 'playlist', `${route.sn}: playlist served, ${session.window.size} segment(s)`);
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl', 'cache-control': 'no-store' });
      return void res.end(body);
    }

    // `segment()` is init + fragment — self-initialising, because Homey's player never fetches
    // `/init.mp4` (kept served anyway, for any player that does ask).
    const body = route.kind === 'init' ? session.window.init : session.window.segment(route.seq);
    if (!body) {
      // Worth reporting rather than a bare 404: a player asking for a segment the window has already
      // evicted is falling behind, and that is a different fault from one that never started.
      this.reportError(`${route.sn}: no ${route.kind === 'init' ? 'init segment' : `segment ${route.seq}`} to serve`);
      return void res.writeHead(404).end();
    }
    this.first(
      session,
      route.kind,
      `${route.sn}: ${route.kind === 'init' ? 'init segment' : 'first media segment'} served, ${body.length} bytes`,
    );
    res.writeHead(200, { 'content-type': 'video/mp4', 'cache-control': 'no-store' });
    res.end(body);
  }

  /** Log the first time a session serves each kind of thing. See {@link Session.seen}. */
  private first(session: Session, kind: string, message: string): void {
    if (session.seen.has(kind)) return;
    session.seen.add(kind);
    this.log(message);
  }

  /**
   * Wait for the camera to produce its first fragment, up to {@link READY_TIMEOUT_MS}.
   *
   * Polled rather than event-driven because the window is a plain object shared with the fragment
   * callback, and a 250 ms poll for at most half a minute is not the expensive part of opening a
   * camera. Gives up early if the session is stopped or replaced underneath us — that session's
   * player is gone and holding its request open helps nobody.
   */
  private async awaitReady(sn: string, session: Session): Promise<boolean> {
    const deadline = Date.now() + this.opts.readyTimeoutMs;
    for (;;) {
      if (session.window.ready) return true;
      if (session.stopped || this.sessions.get(sn) !== session) return false;
      if (Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, READY_POLL_MS));
    }
  }

  /**
   * Reopen a camera whose feed ended while someone was still watching.
   *
   * The session and its window are kept, so the playlist a player is already reading stays valid and
   * its sequence numbers keep climbing. Only the feed underneath is replaced.
   */
  private async restart(sn: string, session: Session): Promise<void> {
    if (session.stopped || this.sessions.get(sn) !== session) return;
    const source = this.opts.resolve(sn);
    if (!source) return void this.stop(sn);

    // Release the old feed FIRST: the SDK holds a recording per open, and reopening without closing
    // is how one camera ends up with two of them.
    const previous = session.close;
    session.close = () => {};
    await this.release(sn, previous);

    if (session.stopped || this.sessions.get(sn) !== session) return;
    if (await this.attach(sn, session, source)) this.log('restarted', sn + memorySuffix());
    else this.reportError(`${sn}: could not restart after the camera stopped`);
  }

  /** Mark a session as still wanted. Returns it, or `undefined` when there is none. */
  private touch(sn: string): Session | undefined {
    const session = this.sessions.get(sn);
    if (session) session.lastRequestAt = Date.now();
    return session;
  }

  /** The playlist request is what opens a camera. */
  private async openOrTouch(sn: string): Promise<Session | undefined> {
    const existing = this.touch(sn);
    if (existing) return existing;

    const source = this.opts.resolve(sn);
    if (!source) return undefined;
    if (this.sessions.size >= this.opts.maxSessions) {
      this.reportError(`refusing ${sn}: already streaming ${this.sessions.size} camera(s)${memorySuffix()}`);
      return undefined;
    }

    // Registered BEFORE opening so a concurrent request cannot open the same camera twice, and so
    // the cap counts an in-flight open.
    const session: Session = {
      window: new HlsWindow({ capacity: this.opts.capacity }),
      close: () => {},
      lastRequestAt: Date.now(),
      openedAt: Date.now(),
      fragments: 0,
      seen: new Set<string>(),
    };
    this.sessions.set(sn, session);

    if (!(await this.attach(sn, session, source))) return undefined;
    this.log('opened', sn + memorySuffix());
    return session;
  }

  /**
   * Point a session at a fresh feed from the camera.
   *
   * Separate from {@link openOrTouch} because a restart needs exactly this and nothing else: the
   * session, its window and its sequence numbers survive, only the feed underneath is replaced.
   */
  private async attach(sn: string, session: Session, source: CameraSource): Promise<boolean> {
    const { window } = session;
    try {
      const close = await source.open({
        onInit: (data) => window.setInit(data),
        onFragment: (data, duration) => {
          window.append(data, duration);
          // Every tenth fragment — roughly twenty seconds — so a session that grows rather than
          // holding steady is visible in the log BEFORE the platform kills the app for it. The
          // previous out-of-memory left nothing behind but the crash line.
          //
          // Counted here rather than off `mediaSequence`, which counts fragments EVICTED: that is 0
          // until the window first fills, so `% 10` would fire on every one of the first few and
          // then go quiet for twenty seconds — noisiest exactly where the least is happening.
          session.fragments += 1;
          if (session.fragments % 10 === 0) {
            this.log(
              `${sn} #${session.fragments}: holding ${Math.round(window.bytes / 1024)} KB` +
                ` in ${window.size} fragments${memorySuffix()}`,
            );
          }
        },
        onEnd: () => {
          // The camera stopped on its own — most often a battery camera whose stream budget expired,
          // measured at around fifty seconds. That is NOT the viewer leaving, so tearing the session
          // down is the wrong response: a player still asking gets nothing more, and from the outside
          // the picture freezes and never comes back.
          //
          // If someone is still watching, open it again. The window survives, so `mediaSequence`
          // keeps climbing and the playlist a player is already reading stays valid across the gap.
          const watching = Date.now() - session.lastRequestAt < this.opts.idleMs;
          this.log(`stream ended ${sn}${watching ? ' — still being watched, restarting' : ''}`);
          if (watching) void this.restart(sn, session);
          else void this.stop(sn);
        },
        onError: (err) => {
          this.reportError('stream', sn, err);
          void this.stop(sn);
        },
      });
      session.close = close;

      // The session can be stopped WHILE `open` is still awaiting, and until this line its closer is
      // a placeholder that tears nothing down. `open` starts draining the camera before it resolves,
      // so an `onError` from that drain — a P2P session that never connected, say — calls `stop`
      // against the placeholder, and the real closer then lands on a session no longer in the map.
      // The recording stayed attached to the shared source, ingesting frames nobody would ever read,
      // for as long as the app ran. Every open/close cycle left another one behind, which is what
      // "too many frames" looks like from outside.
      if (session.stopped || this.sessions.get(sn) !== session) {
        await this.release(sn, close);
        return false;
      }
      return true;
    } catch (err) {
      // `session.close` is the real closer if `open` had already returned one, and the placeholder if
      // it had not — so this releases a camera that opened and then failed on something after it.
      const close = session.close;
      this.sessions.delete(sn);
      this.reportError('could not open', sn, err);
      await this.release(sn, close);
      return false;
    }
  }

  /** Close one camera's session. Safe to call for a serial that has none. */
  async stop(sn: string): Promise<void> {
    const session = this.sessions.get(sn);
    if (!session) return;
    this.sessions.delete(sn);
    // Before awaiting anything: `openOrTouch` reads this to find out that the closer it is holding
    // is the last chance to tear the camera down.
    session.stopped = true;
    session.window.reset();
    await this.release(sn, session.close);
    this.log('closed', sn + memorySuffix());
  }

  /** Run a session's closer, reporting rather than throwing — a failed close must not strand a camera. */
  private async release(sn: string, close: () => Promise<void> | void): Promise<void> {
    try {
      await close();
    } catch (err) {
      this.reportError('close', sn, err);
    }
  }

  /** Close every session whose last request is older than the idle window. */
  private async sweep(now = Date.now()): Promise<void> {
    for (const [sn, session] of [...this.sessions]) {
      if (now - session.lastRequestAt >= this.opts.idleMs) {
        this.log('idle, stopping', sn);
        await this.stop(sn);
      }
    }
  }

  /** For tests: run the idle sweep at a chosen instant instead of waiting for the timer. */
  async sweepNow(now: number): Promise<void> {
    await this.sweep(now);
  }

  async close(): Promise<void> {
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = undefined;
    for (const sn of [...this.sessions.keys()]) await this.stop(sn);
    const server = this.server;
    this.server = undefined;
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
