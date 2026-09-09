/**
 * The Eufy app.
 *
 * Owns exactly one SDK client for the whole app. Drivers and devices never construct their own — a
 * second client would mean a second cloud session, and the cloud allows one per device identity.
 */

import Homey from "homey";
import path from "node:path";
import {
  listLightEffects,
  type EufyMega,
  type LightEffectSummary,
} from "@mega-yfue/eufy-sdk";
import { Session, AuthState, type SessionHost } from "./lib/session.js";
import { Registry } from "./lib/registry.js";
import { FaceRoster } from "./lib/faces.js";
import { memory, memorySuffix } from "./lib/memory.js";
import { LiveEgress } from "./lib/live-egress.js";
import { trustedDeviceName } from "./lib/identity.js";
import { fetchRegions } from "./lib/region.js";
import { reportedRtspUrl } from "./lib/rtsp.js";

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
  private refreshTimer?: ReturnType<typeof setInterval>;

  /** Serves live video for cameras whose station will not. See lib/live-egress.ts. */
  liveEgress?: LiveEgress;

  override async onInit(): Promise<void> {
    this.registry = new Registry(this);
    this.session = new Session({
      app: this as unknown as SessionHost,
      sessionPath: path.join("/userdata", "eufy-session.json"),
    });

    // Re-attach the event fan-out whenever a login produces a client, including after a re-auth.
    this.session.onChange((status) => {
      // Publish sign-in state on EVERY change, so the (read-only) account settings page reflects it —
      // signed out, mid-challenge, or connected — not only the moment a client appears.
      this.homey.settings.set("signedIn", status.state === AuthState.Ok);
      if (status.state !== AuthState.Ok || !this.session.client) return;
      this.registry.attach(this.session.client);
      this.onSignedIn().catch(this.error);
    });

    if (this.session.credentials()) {
      // Fire-and-forget: a Homey app must finish onInit promptly, and login can wait on 2FA forever.
      this.session
        .login()
        .catch((err: unknown) => this.error("[app] initial login failed", err));
    } else {
      this.log("no credentials yet — pair a device to sign in");
    }

    this.cacheCountryList().catch((err: unknown) =>
      this.error("[app] country list", err),
    );
    this.registerWidgets();
    // One egress for every camera that has no station-served RTSP — a port is a visible, shared thing
    // and one is enough. Nothing is opened until a viewer arrives; see lib/live-egress.ts.
    this.liveEgress = new LiveEgress("raw", (message) => this.log(message));

    // What this Homey's video API actually offers. The types ship none of it and the docs host is
    // unreachable from CI, so the runtime is the only source of truth — and the first attempt at this
    // line used `Object.keys`, which lists own enumerable properties and reported `_events, homey,
    // __client`. The methods are on the prototype.
    this.log(`[video] this Homey offers: ${methodsOf((this.homey as unknown as { videos?: object }).videos)}`);

    // The zero point. Every later reading is only meaningful against what the app costs before a
    // camera has streamed anything.
    // Tripwire for docs/investigations/malloc-arenas.md: prints "unset" today because Homey's
    // env.json never reaches process.env — a value here means the platform started injecting one.
    this.log(
      `Eufy app initialised${memorySuffix()} — MALLOC_ARENA_MAX=${process.env.MALLOC_ARENA_MAX ?? "unset"}`,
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

  /**
   * Track whichever number the PLATFORM would kill this app on, not the one that is easiest to read.
   *
   * This used to watch heap-plus-off-heap alone, and that is how a crash went unexplained: a Homey Pro
   * 2026 reached "Memory Warning Limit Reached" while the last line this printed said 37 MB, sampled
   * five times over the intervening two and a half minutes without ever moving. The growth was real and
   * simply not in V8's accounting — see docs/investigations/malloc-arenas.md, and the
   * `MALLOC_ARENA_MAX` reading on the init line above.
   *
   * So the high-water follows **RSS**, which Athom have confirmed is what the watchdog kills on, then
   * the cgroup as a stand-in for a host that will not report RSS from inside its own process (this one),
   * and only then the V8 pair. Every number that was readable goes in the line either way, so the one
   * that moved is visible rather than inferred.
   *
   * None of the three is the watchdog's own reading. `homey api apps get-app-usage --id com.eufy --json`
   * is, and it is the number to compare a line here against when one of these looks wrong.
   */
  private noteMemory(): void {
    const reading = memory();
    const total =
      reading.rssMb ??
      reading.containerMb ??
      reading.heapMb + reading.externalMb;
    if (total < this.memoryHighWater + MEMORY_STEP_MB) return;
    this.memoryHighWater = total;
    this.log(`[app] memory high-water ${total} MB${memorySuffix(reading)}`);
  }

  /**
   * Let the widgets pick a device.
   *
   * An autocomplete rather than Homey's `devices` picker, because that hands back a Homey device id
   * and resolving one needs the Web API — which Homey Cloud does not allow. An autocomplete lets the
   * id BE the serial, which the registry is already keyed by, so nothing has to translate.
   */
  private registerWidgets(): void {
    const dashboards = (
      this.homey as unknown as { dashboards?: ManagerDashboards }
    ).dashboards;
    if (!dashboards) {
      this.log("this Homey has no dashboards manager; widgets not registered");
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
          if (!wanted || name.toLowerCase().includes(wanted))
            out.push({ id: sn, name });
        }
      }
      return out;
    };

    // One try per widget, not one for both. `guard` is the only widget this app ships — the camera one
    // went with the in-app media path — and while a stale `getWidget('camera')` was still in here it
    // threw first and took the guard picker down with it, on every start, silently apart from one error
    // line. A widget that is not installed is not a reason to leave an installed one unwired.
    for (const [widget, setting, drivers] of [
      ["guard", "station", ["station"]],
    ] as const) {
      try {
        dashboards
          .getWidget(widget)
          .registerSettingAutocompleteListener(setting, pick([...drivers]));
      } catch (err) {
        this.error(`[app] could not register the ${widget} widget picker`, err);
      }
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
    this.homey.settings.set("countryList", countries);
    if (source === "fallback")
      this.log("[app] eufy region list unavailable — cached the built-in one");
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
        if (!eufy) throw new Error("not signed in");
        return await eufy.api.getFaces();
      },
      log: (...args) => this.log("[faces]", ...args),
    }));
  }

  private faceRoster?: FaceRoster;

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
    if (
      this.lightEffectsCache &&
      Date.now() - this.lightEffectsCache.at < LIGHT_EFFECTS_TTL_MS
    ) {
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
        this.error("[light] could not fetch the effect catalog", err);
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
  async lightEffectChoices(
    query: string,
  ): Promise<{ id: number; name: string; description?: string }[]> {
    const q = query.trim().toLowerCase();
    const rows = (await this.lightEffects())
      .filter((e) => e.buildable)
      .map((e) => ({ id: e.lightId, name: e.name ?? `Effect ${e.lightId}` }))
      .filter(
        (row) =>
          !q ||
          row.name.toLowerCase().includes(q) ||
          String(row.id).includes(q),
      );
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
    if (id === 0) return this.homey.__("light.no_effect");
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
    if (raw === null || raw === undefined || raw === "") return undefined;
    const value = Number(raw);
    return Number.isFinite(value) ? value : undefined;
  }

  /** The live SDK client, or `undefined` before a successful login. */
  get client(): EufyMega | undefined {
    return this.session?.state === AuthState.Ok
      ? this.session.client
      : undefined;
  }

  /**
   * The `rtsp://` URL the DEVICE reports for this camera — host, path, and the credentials it
   * currently enforces — or `undefined`.
   *
   * READ-ONLY, and that is the whole point: an NVR or the vendor app owns the credentials on a camera
   * it published, so the app reads the pair the device already carries rather than writing its own
   * over it. The device volunteers the URL in its cloud record; this mines the freshest one, checking
   * the camera's own record and its covering station's. The credentials regenerate on every publish
   * toggle, so `rtsp-video.ts` re-verifies whatever this returns before serving it.
   */
  async reportedRtspUrlFor(sn: string): Promise<string | undefined> {
    const eufy = this.client;
    if (!eufy) return undefined;
    try {
      // The live P2P read is the primary source: it provokes the station (publish switch + test-stream,
      // never the credentials) and returns the URL the station pushes back, with the pair it enforces
      // right now. It writes nothing a NAS/NVR cares about, so an already-published stream is undisturbed.
      const live = await eufy.reportedRtspUrl(sn);
      if (live) {
        this.log("[rtsp] reported RTSP URL read over P2P");
        return live;
      }
      // Fallback: mine the cloud record. deviceState().stationSn is the RESOLVED covering station; the
      // record's own stationSn is often empty on an attached device. The camera's own record is
      // preferred (its URL, its credentials), then the covering station's.
      const servingSn = eufy.deviceState(sn).stationSn || sn;
      const devices = await eufy.getDevices();
      const self = devices.find((d) => d.sn === sn);
      const serving = devices.find((d) => d.sn === servingSn);
      const url =
        (self && reportedRtspUrl(self.raw)) ??
        (serving && reportedRtspUrl(serving.raw)) ??
        undefined;
      this.log(
        url
          ? "[rtsp] reported RTSP URL read from the device record"
          : `[rtsp] no reported RTSP URL (no P2P push, no record) for ${sn}`,
      );
      return url;
    } catch (err) {
      this.error("[app] could not read a reported RTSP URL for", sn, err);
      return undefined;
    }
  }

  /**
   * SDK options this app imposes, merged into the client the session builds.
   *
   * `phoneModel` is the name this install reports as its device, so the sign-in shows up as "Homey" in
   * the user's eufy account rather than the SDK's default random phone model — see lib/identity.ts. It
   * is applied here, at client build, so it takes effect on the login itself.
   */
  clientOptions(): Record<string, unknown> {
    const configured = this.numberSetting("pollMs");
    const pollMs =
      configured !== undefined && configured >= 0
        ? configured
        : DEFAULT_POLL_MS;
    return {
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
      const readiness = await eufy?.waitForRealtime({
        timeoutMs: REALTIME_WAIT_MS,
      });
      this.log("[app] realtime", readiness?.state ?? "unavailable");
    } catch (err) {
      this.error("[app] waiting for realtime failed; continuing", err);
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
        devices
          .filter((d) => this.registry.get(d.sn))
          .map((d) => d.stationSn ?? d.sn),
      );
      const spare = warmed.filter((sn) => !wanted.has(sn)).length;
      this.log(
        `[app] P2P warmed ${warmed.length} station(s)` +
          (spare ? `; ${spare} of them own no device paired here` : ""),
      );
    } catch (err) {
      this.error("[app] could not report the P2P warm scope", err);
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
      this.refreshDevices().catch((err: unknown) =>
        this.error("[app] refresh", err),
      );
    }, REFRESH_MS);
  }

  private async refreshDevices(): Promise<void> {
    for (const driver of Object.values(this.homey.drivers.getDrivers())) {
      for (const device of driver.getDevices()) {
        const refresh = (device as { refresh?: () => Promise<void> }).refresh;
        if (typeof refresh === "function")
          await refresh.call(device).catch(this.error);
      }
    }
  }

  /** Re-resolve every paired device against a freshly built client. */
  async reconnectDevices(): Promise<void> {
    for (const driver of Object.values(this.homey.drivers.getDrivers())) {
      for (const device of driver.getDevices()) {
        const connect = (device as { connect?: () => Promise<void> }).connect;
        if (typeof connect === "function")
          await connect.call(device).catch(this.error);
      }
    }
  }

  override async onUninit(): Promise<void> {
    // The egress owns a listening socket and however many P2P pulls are live; an app that goes away
    // without closing them leaves cameras streaming to nobody.
    this.liveEgress?.close();
    this.registry?.detach();
    await this.session?.destroy();
  }
}

/**
 * Every function-valued name reachable on an object, own and inherited.
 *
 * Stops at `Object.prototype`, whose members are noise rather than API.
 */
function methodsOf(subject: object | undefined): string {
  if (!subject) return "(no such manager)";
  const names = new Set<string>();
  for (let at: object | null = subject; at && at !== Object.prototype; at = Object.getPrototypeOf(at)) {
    for (const name of Object.getOwnPropertyNames(at)) {
      if (name === "constructor") continue;
      try {
        if (typeof (subject as Record<string, unknown>)[name] === "function") names.add(name);
      } catch {
        /* a getter that throws is not a method worth naming */
      }
    }
  }
  return [...names].sort().join(", ") || "(no methods)";
}

// Homey instantiates the default export.
export default EufyApp;
