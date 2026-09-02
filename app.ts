/**
 * The Eufy app.
 *
 * Owns exactly one SDK client for the whole app. Drivers and devices never construct their own — a
 * second client would mean a second cloud session, and the cloud allows one per device identity.
 */

import Homey from 'homey';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { freshestLanIp, isPrivateIpv4, reportedRtspUrl, type EufyMega } from '@mega-yfue/eufy-sdk';
import { Session, AuthState, type SessionHost } from './lib/session.js';
import { Registry } from './lib/registry.js';
import { MediaServer, type CameraSource } from './lib/media-server.js';
import { isCloud } from './lib/platform.js';
import { FfmpegResolver } from './lib/ffmpeg.js';
import { FaceRoster } from './lib/faces.js';
import { memory, memorySuffix } from './lib/memory.js';
import { fetchRegions } from './lib/region.js';

/** What the media server needs of a paired device. Implemented only by the camera tiles. */
interface CameraCapable {
  cameraSource(): CameraSource | undefined;
}

/**
 * `homey.dashboards` is not in `homey-apps-sdk-v3-types@0.3.12` though it exists at runtime.
 * Declared here rather than cast at the call site, so there is one place to delete when the types
 * catch up — the same treatment `homey.videos` gets in `lib/camera-device.ts`.
 */
interface WidgetHandle {
  registerSettingAutocompleteListener(
    setting: string,
    listener: (query: string) => Promise<{ id: string; name: string }[]>,
  ): void;
}
interface ManagerDashboards {
  getWidget(id: string): WidgetHandle;
}

/** How often to re-read slow cloud state. The SDK default; exposed because it is worth tuning. */
const DEFAULT_POLL_MS = 600_000;

/**
 * How often to push what the SDK holds into Homey.
 *
 * Not a cloud poll — see `startRefreshLoop`. Frequent enough that a robot vacuum's MQTT-pushed state
 * shows up promptly, cheap because it reads memory for any device kept fresh by push.
 */
const REFRESH_MS = 30_000;

/** How long to wait for push and MQTT before resolving devices. Expiry is not a failure. */
const REALTIME_WAIT_MS = 20_000;

/** Report memory only once it has climbed this much past the last reported high. */
const MEMORY_STEP_MB = 8;

export class EufyApp extends Homey.App {
  registry!: Registry;
  session!: Session;
  /** One HTTP listener for every camera — see lib/media-server.ts for why it is not one per device. */
  media?: MediaServer;
  /**
   * The `ffmpeg` this Homey can run, or `undefined` where there is none.
   *
   * Read by `clientOptions()` and by the camera tiles, which install the Snapshot image only when
   * there is a binary behind it. See lib/ffmpeg.ts for why it is resolved before the first login.
   */
  ffmpegPath?: string;
  private refreshTimer?: ReturnType<typeof setInterval>;

  override async onInit(): Promise<void> {
    this.registry = new Registry(this);
    this.session = new Session({
      app: this as unknown as SessionHost,
      sessionPath: path.join('/userdata', 'eufy-session.json'),
    });

    // Re-attach the event fan-out whenever a login produces a client, including after a re-auth.
    this.session.onChange((status) => {
      if (status.state !== AuthState.Ok || !this.session.client) return;
      this.registry.attach(this.session.client);
      this.onSignedIn().catch(this.error);
    });

    // Before the first login, because the SDK copies `ffmpegPath` into its command router when the
    // client is BUILT — a binary that lands later cannot reach a client that is already up.
    this.resolveFfmpeg();

    if (this.session.credentials()) {
      // Fire-and-forget: a Homey app must finish onInit promptly, and login can wait on 2FA forever.
      this.session.login().catch((err: unknown) => this.error('[app] initial login failed', err));
    } else {
      this.log('no credentials yet — pair a device to sign in');
    }

    await this.startMedia();
    this.cacheCountryList().catch((err: unknown) => this.error('[app] country list', err));
    this.registerWidgets();
    // The zero point. Every later reading is only meaningful against what the app costs before a
    // camera has streamed anything.
    // Tripwire for docs/investigations/malloc-arenas.md: prints "unset" today because Homey's
    // env.json never reaches process.env — a value here means the platform started injecting one.
    this.log(
      `Eufy app initialised${memorySuffix()} — MALLOC_ARENA_MAX=${process.env.MALLOC_ARENA_MAX ?? 'unset'}`,
    );
  }

  /**
   * Log memory when it reaches a new high, and only then.
   *
   * A Homey Pro app is killed on a memory limit with no indication of what grew, and a periodic line
   * would bury the log in noise a healthy app has no reason to print. A high-water mark does neither:
   * a stable app prints a handful of lines during start-up and then goes quiet forever, while one
   * that leaks prints a staircase — and the staircase is timestamped against everything else in the
   * log, so what it climbs alongside is visible without a profiler.
   */
  private memoryHighWater = 0;

  private noteMemory(): void {
    // Heap PLUS off-heap, because the off-heap half is the video and is the half that moves. RSS
    // would be the better single number, but Homey's app container has no `/proc` entry for libuv to
    // read it from — see lib/memory.ts. These two come from V8 in-process and are always available.
    const { heapMb, externalMb, rssMb } = memory();
    const total = heapMb + externalMb;
    if (total < this.memoryHighWater + MEMORY_STEP_MB) return;
    this.memoryHighWater = total;
    this.log(`[app] memory high-water ${total} MB (heap ${heapMb}, video ${externalMb}${rssMb === undefined ? '' : `, rss ${rssMb}`})`);
  }

  /**
   * Note whether this host has an ffmpeg, once, before the client is built — the SDK copies
   * `ffmpegPath` into its command router at construction, so a binary found later cannot reach it.
   *
   * Nothing is bundled and nothing is downloaded any more. Both were built on the assumption that
   * Homey Pro can execute a binary, and that is measured false — the platform will not start ANY
   * child process. Live video and in-process snapshots need no binary; only the self-hosted RTSP
   * frame-grab does, and a self-hosted owner installs ffmpeg as a package or points the setting at
   * one.
   */
  private resolveFfmpeg(): void {
    this.ffmpegPath = new FfmpegResolver({
      log: (...args) => this.log(...(args as [])),
      error: (...args) => this.error(...(args as [])),
      override: String(this.homey.settings.get('ffmpegPath') ?? ''),
      cloud: isCloud(this.homey),
    }).cached();
    if (this.ffmpegPath) this.log('[app] ffmpeg:', this.ffmpegPath);
  }

  /**
   * Let the widgets pick a device.
   *
   * An autocomplete rather than Homey's `devices` picker, because that hands back a Homey device id
   * and resolving one needs the Web API — which Homey Cloud does not allow. An autocomplete lets the
   * id BE the serial, which the registry is already keyed by, so nothing has to translate.
   */
  private registerWidgets(): void {
    const dashboards = (this.homey as unknown as { dashboards?: ManagerDashboards }).dashboards;
    if (!dashboards) {
      this.log('this Homey has no dashboards manager; widgets not registered');
      return;
    }

    const pick = (drivers: string[]) => async (query: string) => {
      const wanted = query.trim().toLowerCase();
      const out: { id: string; name: string }[] = [];
      for (const id of drivers) {
        let driver;
        try {
          driver = this.homey.drivers.getDriver(id);
        } catch {
          continue; // a driver with nothing paired
        }
        for (const device of driver.getDevices()) {
          const sn = (device.getData() as { sn?: string }).sn;
          const name = device.getName();
          if (!sn) continue;
          if (!wanted || name.toLowerCase().includes(wanted)) out.push({ id: sn, name });
        }
      }
      return out;
    };

    try {
      dashboards.getWidget('camera').registerSettingAutocompleteListener('camera', pick(['camera', 'doorbell']));
      dashboards.getWidget('guard').registerSettingAutocompleteListener('station', pick(['station']));
    } catch (err) {
      this.error('[app] could not register widget pickers', err);
    }
  }

  /**
   * Cache eufy's country list into settings for the settings page to read.
   *
   * Not an app API: Homey Cloud does not allow `api.js`, and this app ships for both platforms. The
   * settings page therefore reads a setting rather than calling the app, and this keeps that setting
   * fresh from the same source the pair view uses.
   */
  private async cacheCountryList(): Promise<void> {
    const { countries, source } = await fetchRegions();
    this.homey.settings.set('countryList', countries);
    if (source === 'fallback') this.log('[app] eufy region list unavailable — cached the built-in one');
  }

  /**
   * Start the media listener.
   *
   * Failure is not fatal: everything except live video keeps working, and a camera that cannot stream
   * is far better than an app that will not start.
   */
  private async startMedia(): Promise<void> {
    this.media = new MediaServer({
      // Only a camera device implements `cameraSource`; every other paired device resolves to
      // undefined, which the server answers as "not a camera" rather than opening anything.
      resolve: (sn) => (this.registry.get(sn) as Partial<CameraCapable> | undefined)?.cameraSource?.(),
      log: (...args) => this.log(...args),
      error: (...args) => this.error(...args),
      maxSessions: this.streamLimit(),
      // The listener has to answer the LAN for a phone to play a stream, so the URLs carry a secret
      // rather than the server trusting whoever reaches it. Minted per run, held only in memory.
      token: randomBytes(16).toString('base64url'),
    });
    try {
      await this.media.listen(0);
    } catch (err) {
      this.error('[app] media server could not start; live video unavailable', err);
      this.media = undefined;
    }
  }

  /**
   * The account's enrolled faces, for naming a recognised person.
   *
   * One per app, not per device: the roster is an account-level list, and four cameras seeing the
   * same person should share both the cache and the one request that filled it. Built lazily, so an
   * account that never recognises anybody never calls the endpoint.
   */
  get faces(): FaceRoster {
    return (this.faceRoster ??= new FaceRoster({
      fetch: async () => {
        const eufy = this.client;
        if (!eufy) throw new Error('not signed in');
        return await eufy.api.getFaces();
      },
      log: (...args) => this.log('[faces]', ...args),
    }));
  }

  private faceRoster?: FaceRoster;

  /**
   * The LAN address of the device that SERVES this camera's RTSP stream.
   *
   * A HomeBase-attached camera is served by its station, a standalone one by itself, so the address
   * wanted is the station record's — which is why this resolves `stationSn` first rather than reading
   * the camera's own. `freshestLanIp` prefers a timestamped param IP over the record's `ip_addr`,
   * which is frozen at pairing and goes stale the moment a device changes subnet.
   *
   * Re-read from the roster on every call rather than cached: this is asked when a viewer opens a
   * camera, which is exactly when a stale address would be discovered the expensive way.
   */
  async lanIpFor(sn: string): Promise<string | undefined> {
    const eufy = this.client;
    if (!eufy) return undefined;
    try {
      // `deviceState().stationSn` is the RESOLVED covering station. The record's own `stationSn`
      // field is frequently absent or empty on attached devices (the SDK documents this on a
      // T8010's sensors), and keying on it silently resolves an attached camera to ITSELF — a
      // session lookup that finds nothing and a record read that finds a battery camera with no IP.
      const servingSn = eufy.deviceState(sn).stationSn || sn;
      // The best evidence outranks every record field: a LIVE P2P session is, by definition,
      // exchanging datagrams with the station at its address right now. Only a private address
      // counts — a relay-connected session carries the relay's WAN address, which serves no RTSP.
      const session = eufy.getP2pSessions().get(servingSn);
      const live = session?.remoteAddress?.host;
      if (live && isPrivateIpv4(live)) return live;
      const devices = await eufy.getDevices();
      const self = devices.find((d) => d.sn === sn);
      const serving = devices.find((d) => d.sn === servingSn) ?? self;
      const recorded = serving ? freshestLanIp(serving.raw) : undefined;
      if (recorded) return recorded;
      // Last resort: the host inside a device-reported rtsp:// URL, if the record carries one.
      const reported = (serving && reportedRtspUrl(serving.raw)) ?? (self && reportedRtspUrl(self.raw));
      const host = reported ? new URL(reported).hostname : undefined;
      if (host && isPrivateIpv4(host)) return host;
      // Say which link broke, or the next log is the same dead end with no lead to pull on.
      const sessionNote = !session
        ? 'no live P2P session'
        : !session.isConnected
          ? 'P2P session not connected yet'
          : live
            ? `P2P connected via relay (${live} is not a LAN address)`
            : 'P2P connected but its address is unknown';
      this.log(
        `[app] no LAN address for ${sn}: serving station ${servingSn} — ${sessionNote}; no private IP in the cloud record; no device-reported rtsp URL`,
      );
      return undefined;
    } catch (err) {
      this.error('[app] could not resolve a LAN address for', sn, err);
      return undefined;
    }
  }

  /**
   * The path of a device-reported `rtsp://` URL from the cloud record, or `undefined`.
   *
   * A HINT for path discovery, probed before the built-in candidates and confirmed with the same
   * `DESCRIBE` — the record is device-volunteered data, not a promise the path is served today.
   */
  async reportedRtspPathFor(sn: string): Promise<string | undefined> {
    try {
      const reported = await this.reportedRtspUrlFor(sn);
      if (!reported) return undefined;
      const path = new URL(reported).pathname;
      return path && path !== '/' ? path : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * The complete `rtsp://` URL the device reported into its cloud record — host, path and the
   * device's OWN embedded credentials — or `undefined`. This is the link the vendor app's NAS page
   * displays; a publication the user enabled there is adopted by playing exactly this, untouched.
   */
  async reportedRtspUrlFor(sn: string): Promise<string | undefined> {
    const eufy = this.client;
    if (!eufy) return undefined;
    try {
      // The record's copy is the fallback AND the yardstick: hardware proved it serves a PREVIOUS
      // cycle's URL (the vendor app regenerates the embedded credentials on every publish toggle,
      // and the old pair authenticates nothing), so a live P2P read that merely echoes it produced
      // nothing useful. Both are fetched so the log can say which one won.
      const servingSn = eufy.deviceState(sn).stationSn || sn;
      const devices = await eufy.getDevices();
      const self = devices.find((d) => d.sn === sn);
      const serving = devices.find((d) => d.sn === servingSn) ?? self;
      const record = (self && reportedRtspUrl(self.raw)) ?? (serving && reportedRtspUrl(serving.raw)) ?? undefined;

      // The live P2P read — the only source of the current credentials. It opens the station's
      // session on demand and is time-bounded inside the SDK.
      const fresh = await eufy.reportedRtspUrl(sn);
      if (fresh && fresh !== record) {
        this.log('[rtsp] live P2P read produced a fresh URL (differs from the cloud record)');
        return fresh;
      }
      this.log(
        fresh
          ? '[rtsp] reported URL matches the cloud record — the live read did not produce a newer one'
          : '[rtsp] no live P2P URL within the window; falling back to the cloud record',
      );
      return fresh ?? record;
    } catch {
      return undefined;
    }
  }

  /** Where the widget fetches this camera's retained thumbnail. */
  async snapshotUrlFor(sn: string): Promise<string> {
    if (!this.media) throw new Error('media server is not running');
    const port = this.media.address();
    const host = isCloud(this.homey) ? '127.0.0.1' : (await this.homey.cloud.getLocalAddress()).split(':')[0];
    return `http://${host}:${port}${this.media.pathPrefix}/snapshot/${sn}.jpg`;
  }

  /**
   * A numeric setting, or `undefined` where the user has not set one.
   *
   * `Number(null)` is `0`, and `Number.isFinite(0)` is true — so an UNSET Homey setting, which reads
   * back as `null`, sailed through a finite check as a deliberate zero. That silently pinned the
   * stream cap to 1 (clamped up from 0) and the poll interval to 0, on every install that had never
   * opened the settings page. Which is all of them.
   */
  private numberSetting(key: string): number | undefined {
    const raw = this.homey.settings.get(key);
    if (raw === null || raw === undefined || raw === '') return undefined;
    const value = Number(raw);
    return Number.isFinite(value) ? value : undefined;
  }

  /**
   * Whether live video may only come from eufy's own RTSP server.
   *
   * On this app's HLS path the video passes through this process — a P2P session, the SDK's muxer and
   * a window of fragments, all inside Homey's per-app memory limit. RTSP does not: Homey's player
   * pulls from the station directly and nothing lands here. On a Homey where that budget is the
   * binding constraint, the honest choice is to serve only what costs nothing, and show no live video
   * on a camera that cannot do it — rather than to serve it and risk the app.
   */
  get rtspOnly(): boolean {
    return Boolean(this.homey.settings.get('rtspOnly'));
  }

  /** How many cameras may stream at once, from settings. Clamped: each session costs real memory. */
  private streamLimit(): number {
    const configured = this.numberSetting('maxSessions');
    return configured === undefined ? 2 : Math.min(6, Math.max(1, Math.round(configured)));
  }

  /**
   * The URL Homey should fetch this camera's playlist from.
   *
   * On Homey Pro the fetch comes from elsewhere on the network, so the URL is built from Homey's own
   * LAN address. On Homey Cloud there is no LAN address and the fetch happens inside the same
   * sandbox, so loopback is the honest answer — see lib/platform.ts.
   */
  async mediaUrlFor(sn: string): Promise<string> {
    if (!this.media) throw new Error('media server is not running');
    const port = this.media.address();
    const host = isCloud(this.homey) ? '127.0.0.1' : (await this.homey.cloud.getLocalAddress()).split(':')[0];
    return `http://${host}:${port}${this.media.pathPrefix}/live/${sn}/index.m3u8`;
  }

  /** The live SDK client, or `undefined` before a successful login. */
  get client(): EufyMega | undefined {
    return this.session?.state === AuthState.Ok ? this.session.client : undefined;
  }

  /**
   * SDK options this app imposes, merged into the client the session builds.
   *
   * `ffmpegPath` is passed only when a binary has been PROVED to run here — see lib/ffmpeg.ts.
   * Naming one that does not exist would turn a clean "no live snapshot" into a spawn error on every
   * attempt, and leaving it unset is not the same thing: unset means the SDK looks up the bare name
   * on `PATH`, which is the right fallback on a host that has a system ffmpeg.
   */
  clientOptions(): Record<string, unknown> {
    const configured = this.numberSetting('pollMs');
    const pollMs = configured !== undefined && configured >= 0 ? configured : DEFAULT_POLL_MS;
    return {
      ...(this.ffmpegPath ? { ffmpegPath: this.ffmpegPath } : {}),
      pollMs,
      // Tie the SDK's read-through cache to the user's poll interval, so the refresh loop below
      // pushes state often without ever fetching from the cloud more often than they asked for.
      cacheTtlMs: pollMs > 0 ? pollMs : DEFAULT_POLL_MS,
    };
  }

  /**
   * Bring devices up once a sign-in completes.
   *
   * Waits for the realtime channels first. A device whose state exists only on its realtime wire —
   * a robot vacuum — resolves with nothing installed if its first report has not arrived, and
   * `getDevice()` only waits a few seconds for it. Resolving devices before MQTT is up is the
   * difference between a vacuum that works and one that shows an empty tile.
   *
   * A timeout is not a failure: the devices come up either way, and the refresh loop fills in
   * whatever arrives late.
   */
  private async onSignedIn(): Promise<void> {
    const eufy = this.session.client;
    try {
      const readiness = await eufy?.waitForRealtime({ timeoutMs: REALTIME_WAIT_MS });
      this.log('[app] realtime', readiness?.state ?? 'unavailable');
    } catch (err) {
      this.error('[app] waiting for realtime failed; continuing', err);
    }
    await this.reconnectDevices();
    await this.reportWarmScope();
    this.startRefreshLoop();
  }

  /**
   * Say how many stations the SDK dialled that nothing here needs.
   *
   * `autoRealtime` warms P2P for every WIRED station on the ACCOUNT — a standalone mains camera is
   * its own station, so one that was never paired, or is switched off, is dialled at every login and
   * runs to its timeout. There is no way to narrow that from here: `autoRealtime` is all-or-nothing
   * and the bring-up methods behind it are private, so turning it off would lose push and MQTT too.
   * See docs/investigations/scoped-p2p-warm.md for the SDK option that would fix it.
   *
   * Until then this at least says how much it costs on this account. COUNTS, not serials: a log line
   * gets pasted into an issue, and a serial does not belong in one.
   */
  private async reportWarmScope(): Promise<void> {
    const eufy = this.client;
    if (!eufy) return;
    try {
      const warmed = [...eufy.getP2pSessions().keys()];
      if (warmed.length === 0) return;

      const devices = await eufy.getDevices();
      const wanted = new Set(
        devices.filter((d) => this.registry.get(d.sn)).map((d) => d.stationSn ?? d.sn),
      );
      const spare = warmed.filter((sn) => !wanted.has(sn)).length;
      this.log(
        `[app] P2P warmed ${warmed.length} station(s)` +
          (spare ? `; ${spare} of them own no device paired here` : ''),
      );
    } catch (err) {
      this.error('[app] could not report the P2P warm scope', err);
    }
  }

  /**
   * Push SDK state into Homey on a timer.
   *
   * Events alone are not enough: most capabilities emit none at all — every vacuum capability, and
   * leak, smoke and CO on the sensor side — so a device driven only by events is frozen at whatever
   * it had when it was first resolved. This is the loop that makes those devices live.
   *
   * It is not a cloud poll. `getProperties()` reads what the SDK already holds and only schedules a
   * fetch when its own cache has gone stale, which `cacheTtlMs` ties to the user's poll interval —
   * so a fast tick costs nothing for a device kept fresh by push, and cannot out-poll the setting.
   */
  private startRefreshLoop(): void {
    if (this.refreshTimer) return;
    this.refreshTimer = this.homey.setInterval(() => {
      this.noteMemory();
      this.refreshDevices().catch((err: unknown) => this.error('[app] refresh', err));
    }, REFRESH_MS);
  }

  private async refreshDevices(): Promise<void> {
    for (const driver of Object.values(this.homey.drivers.getDrivers())) {
      for (const device of driver.getDevices()) {
        const refresh = (device as { refresh?: () => Promise<void> }).refresh;
        if (typeof refresh === 'function') await refresh.call(device).catch(this.error);
      }
    }
  }

  /** Re-resolve every paired device against a freshly built client. */
  async reconnectDevices(): Promise<void> {
    for (const driver of Object.values(this.homey.drivers.getDrivers())) {
      for (const device of driver.getDevices()) {
        const connect = (device as { connect?: () => Promise<void> }).connect;
        if (typeof connect === 'function') await connect.call(device).catch(this.error);
      }
    }
  }

  override async onUninit(): Promise<void> {
    this.registry?.detach();
    await this.session?.destroy();
  }
}

// Homey instantiates the default export.
export default EufyApp;
