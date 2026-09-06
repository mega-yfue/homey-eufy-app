/**
 * The Eufy app.
 *
 * Owns exactly one SDK client for the whole app. Drivers and devices never construct their own — a
 * second client would mean a second cloud session, and the cloud allows one per device identity.
 */

import Homey from 'homey';
import path from 'node:path';
import { listLightEffects, type EufyMega, type LightEffectSummary } from '@mega-yfue/eufy-sdk';
import { Session, AuthState, type SessionHost } from './lib/session.js';
import { Registry } from './lib/registry.js';
import { isCloud } from './lib/platform.js';
import { FfmpegResolver } from './lib/ffmpeg.js';
import { FaceRoster } from './lib/faces.js';
import { memory, memorySuffix } from './lib/memory.js';
import { trustedDeviceName } from './lib/identity.js';
import { fetchRegions } from './lib/region.js';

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
 * How long the light-effect catalog is cached. The gallery is per-account and effectively static, and
 * fetching it scans eufy's whole effect-id band, so an hour is plenty and keeps a Flow autocomplete
 * from refetching on every keystroke.
 */
const LIGHT_EFFECTS_TTL_MS = 3_600_000;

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
  /**
   * The `ffmpeg` this Homey can run, or `undefined` where there is none (yet).
   *
   * Read by `clientOptions()` and by the camera tiles, which install the Snapshot image only when
   * there is a binary behind it. Resolved before the first login, and filled in later by a download
   * that lands after start — see lib/ffmpeg.ts for which consumers see which.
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
      // Publish sign-in state on EVERY change, so the (read-only) account settings page reflects it —
      // signed out, mid-challenge, or connected — not only the moment a client appears.
      this.homey.settings.set('signedIn', status.state === AuthState.Ok);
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
   * The one source is the static build fetched into `/userdata` for this OS and architecture. A
   * host with none yet fetches it in the background, because a download of tens of megabytes must
   * not hold up `onInit` or the login. When it lands, the app's own RTSP frame-grab uses it at once
   * (it reads `ffmpegPath` per call); the SDK's snapshot path picks it up at the next start. Homey
   * Cloud fetches nothing, and a host that has already fetched a build it will not run keeps the
   * file rather than fetching the same bytes again — see lib/ffmpeg.ts.
   */
  private resolveFfmpeg(): void {
    const resolver = new FfmpegResolver({
      log: (...args) => this.log(...(args as [])),
      error: (...args) => this.error(...(args as [])),
      cloud: isCloud(this.homey),
    });
    this.ffmpegPath = resolver.cached();
    if (this.ffmpegPath) {
      this.log('[app] ffmpeg:', this.ffmpegPath);
      return;
    }
    resolver
      .fetch()
      .then((fetched) => {
        if (!fetched) return;
        this.ffmpegPath = fetched;
        this.log('[app] ffmpeg fetched to', fetched, '— the SDK snapshot path uses it from the next start');
      })
      .catch((err: unknown) => this.error('[app] ffmpeg fetch failed', err));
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
   * The `rtsp://` URL the DEVICE reports for this camera — host, path, and the credentials it
   * currently enforces — or `undefined`.
   *
   * The credentials are the point: the device regenerates them on every publish toggle, so this
   * reads the live pair rather than imposing one, and a NAS/NVR already consuming the stream keeps
   * working. The live P2P read (which opens the station's session on demand and is time-bounded in
   * the SDK) is the only source of the current pair; the cloud record lags a cycle and is the
   * fallback. Both are fetched so the log can say which one answered.
   */
  async reportedRtspUrlFor(sn: string): Promise<string | undefined> {
    const eufy = this.client;
    if (!eufy) return undefined;
    try {
      // The client does the whole job: a live P2P read for the freshly-generated credentials, then a
      // read-through per-device record fetch as the fallback. That is stricter than mining the roster
      // here — the roster caches the previous credential pair, which authenticates nothing — so this
      // defers to it rather than duplicating (and coupling to) the SDK's transport-level miner.
      const url = await eufy.reportedRtspUrl(sn);
      this.log(url ? '[rtsp] reported RTSP URL read' : '[rtsp] no reported RTSP URL (no live read, no cloud record)');
      return url;
    } catch {
      return undefined;
    }
  }

  /** The light-effect catalog, cached — see {@link lightEffects}. */
  private lightEffectsCache?: { at: number; effects: LightEffectSummary[] };
  private lightEffectsInFlight?: Promise<LightEffectSummary[]>;

  /**
   * The eufy light-effect gallery for this account — the catalog `smart_light.setEffect` selects from.
   *
   * Fetched from the SDK (`listLightEffects`, which scans eufy's effect-id band and resolves each over
   * HTTP) and cached: the catalog is per-account and effectively static, while a Flow autocomplete asks
   * on every keystroke, so refetching each time would hammer the cloud. A fetch in flight is shared, and
   * a failure falls back to the last good list (or empty) rather than throwing into the autocomplete.
   */
  async lightEffects(): Promise<LightEffectSummary[]> {
    if (this.lightEffectsCache && Date.now() - this.lightEffectsCache.at < LIGHT_EFFECTS_TTL_MS) {
      return this.lightEffectsCache.effects;
    }
    const eufy = this.client;
    if (!eufy) return this.lightEffectsCache?.effects ?? [];
    this.lightEffectsInFlight ??= listLightEffects(eufy.api)
      .then((effects) => {
        this.lightEffectsCache = { at: Date.now(), effects };
        this.log(`[light] effect catalog: ${effects.length} entries`);
        return effects;
      })
      .catch((err: unknown) => {
        this.error('[light] could not fetch the effect catalog', err);
        return this.lightEffectsCache?.effects ?? [];
      })
      .finally(() => {
        this.lightEffectsInFlight = undefined;
      });
    return this.lightEffectsInFlight;
  }

  /**
   * The light-effect autocomplete rows a Flow card offers, filtered by what the user has typed.
   *
   * Only BUILDABLE entries: `setEffect` refuses a catalog entry whose definition it cannot turn into
   * wire fields, so offering one would let the user pick something that then fails. Each row's `id` is
   * the `lightId` the method takes; `name` is what the user sees, and the colour swatch (when the
   * catalog carries one) rides along as the description.
   */
  async lightEffectChoices(query: string): Promise<{ id: number; name: string; description?: string }[]> {
    const q = query.trim().toLowerCase();
    const rows = (await this.lightEffects())
      .filter((e) => e.buildable)
      .map((e) => ({ id: e.lightId, name: e.name ?? `Effect ${e.lightId}` }))
      .filter((row) => !q || row.name.toLowerCase().includes(q) || String(row.id).includes(q));
    // Homey shows a bounded list; keep it snappy and the most-relevant first (name matches, then id).
    return rows.slice(0, 50);
  }

  /**
   * The NAME of one light effect, from the same cached catalog the effect card is filled from.
   *
   * What the light's effect readout shows, so a person sees "Presidents Day" rather than `10451` —
   * see `LOOKUPS` in lib/capability-map.ts. `0` is the light's own way of saying nothing is playing,
   * and an id the catalog does not carry is named after itself rather than dropped: the run IS
   * playing something, and saying so with a number beats an empty readout.
   */
  async lightEffectName(id: number): Promise<string | undefined> {
    if (!Number.isFinite(id)) return undefined;
    if (id === 0) return this.homey.__('light.no_effect');
    const effect = (await this.lightEffects()).find((e) => e.lightId === id);
    return effect?.name ?? `Effect ${id}`;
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
   *
   * `phoneModel` is the name this install reports as its device, so the sign-in shows up as "Homey" in
   * the user's eufy account rather than the SDK's default random phone model — see lib/identity.ts. It
   * is applied here, at client build, so it takes effect on the login itself.
   */
  clientOptions(): Record<string, unknown> {
    const configured = this.numberSetting('pollMs');
    const pollMs = configured !== undefined && configured >= 0 ? configured : DEFAULT_POLL_MS;
    return {
      ...(this.ffmpegPath ? { ffmpegPath: this.ffmpegPath } : {}),
      phoneModel: trustedDeviceName(this.homey.settings),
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
