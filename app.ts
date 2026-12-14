/**
 * The Anker Eufy app.
 *
 * Owns exactly one SDK client for the whole app. Drivers and devices never construct their own — a
 * second client would mean a second cloud session, and the cloud allows one per device identity.
 */

import { bootMemory } from "./lib/boot-mark.js"; // first, so it reads memory before everything else loads
import { MAX_OPTIMIZED_BYTECODE_SIZE } from "./lib/compiler-memory.js";
import Homey from "homey";
import path from "node:path";
import {
  LIVE_TRACE_MESSAGE,
  listLightEffects,
  type EufyDevice,
  type EufyMega,
  type LightEffectSummary,
  type StationFace,
} from "@mega-yfue/eufy-sdk";
import { Session, AuthState, type SessionHost } from "./lib/session.js";
import { Registry } from "./lib/registry.js";
import { FaceRoster, stationsOf } from "./lib/faces.js";
import { MemoryTrail, Reclaim, capYoungGeneration, collector, memory, memorySuffix, sampleHeap } from "./lib/memory.js";
import { LiveEgress } from "./lib/live-egress.js";
import { trustedDeviceName } from "./lib/identity.js";
import { RepeatFilter, traceKey } from "./lib/log-repeat.js";
import { reportedRtspUrl } from "./lib/rtsp.js";
import { NO_CATALOG_ENTRY, effectLabels, namedEffectChoices, type CapabilityOption } from "./lib/capability-map.js";
import { LegacyApps } from "./lib/legacy-apps.js";
import { ReadyGate } from "./lib/ready-gate.js";
import { ActivityLog } from "./lib/activity.js";
import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { StreamHost } from "./lib/stream-host.js";
import { isCloud } from "./lib/platform.js";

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
 * How many gallery effects the device picker offers.
 *
 * NOW A MEASUREMENT, not the guess it started as. eufy's id band (10001-10999) admits up to ~1000
 * entries, so the first cap here was 250 — a ceiling against a gallery nobody had counted. A real
 * account has since been counted: 675 catalog entries, 461 of them buildable. 500 covers that whole
 * gallery with room for it to grow, and the sync log is still what would say it had outgrown this.
 *
 * Raising it costs per-device resident memory, because the domain is installed into per-device
 * capability options on a host with ~31 MB of discretionary budget. An entry is a short id and a
 * name, so the extra ~210 run to tens of kilobytes per light — affordable at the scale a Homey holds
 * lights, which is why the whole gallery beats a partial one.
 *
 * Because entries are SORTED BY NAME before this slice, a cap that bites does not drop the least
 * useful effects — it drops whatever sits past the cutoff letter, and the light reporting one of them
 * then shows a bare `Effect <id>` in the picker. That is the cost this number exists to avoid, and
 * the Flow autocomplete (which filters by what the user types) remains the path for a gallery that
 * one day exceeds it.
 */
const MAX_EFFECT_OPTIONS = 500;

/**
 * How often to push what the SDK holds into Homey.
 *
 * Not a cloud poll — see `startRefreshLoop`. Frequent enough that a robot vacuum's MQTT-pushed state
 * shows up promptly, cheap because it reads memory for any device kept fresh by push.
 */
const REFRESH_MS = 30_000;

/** How long to wait for push and MQTT before resolving devices. Expiry is not a failure. */
const REALTIME_WAIT_MS = 20_000;

/**
 * How long a device waits for this app to be ready to bring it up — see {@link EufyApp.whenReady}.
 *
 * Generous, because the thing being waited for is a login: a slow account, a region redirect and the
 * realtime wait above all sit inside it, and the cost of giving up early is a device that reports
 * itself as not signed in while the sign-in it needed was seconds away. The cost of waiting is
 * nothing a user can see — the device is held unavailable either way.
 *
 * A login that needs a 2FA code never lands on its own, which is what the budget is really for:
 * whenever the code is finally entered, `reconnectDevices` brings every device up regardless.
 */
const READY_WAIT_MS = 60_000;

/** Report memory only once it has climbed this much past the last reported high. */
const MEMORY_STEP_MB = 8;

/** Between high-water marks, report memory this often, so every diagnostic report's log tail holds a reading. */
const MEMORY_LINE_MS = 30 * 60_000;

/** How often the V8 figures are checked for a climb worth collecting. A reading is in-process and costs nothing. */
const RECLAIM_CHECK_MS = 5_000;

/** Collect once heap plus off-heap has climbed this far past what the last collection left. */
const RECLAIM_STEP_MB = 4;

/** Never collect more often than this: a full collection stops the event loop while it runs. */
const RECLAIM_GAP_MS = 15_000;

export class EufyApp extends Homey.App {
  registry!: Registry;
  session!: Session;
  private refreshTimer?: ReturnType<typeof setInterval>;
  private reclaimTimer?: ReturnType<typeof setInterval>;

  /**
   * The process-level catch for a session rejection the SDK leaves unawaited. See
   * {@link Session.strayRejection}; anything else is rethrown, so it still crashes and still reports.
   */
  private readonly onUnhandledRejection = (reason: unknown): void => {
    if (!this.session?.strayRejection(reason)) throw reason;
  };

  /** Serves live video for cameras whose station will not. See lib/live-egress.ts. */
  liveEgress?: LiveEgress;
  /** Present only when live pulls are moved to a child process — see {@link startStreamHost}. */
  streamHost?: StreamHost;

  /**
   * Which eufy apps this one replaces are still on this Homey, so pairing can greet a returning
   * user. Owned here rather than by a driver because the answer is the same for all nine of them and
   * is worth probing once. See lib/legacy-apps.ts.
   */
  legacyApps!: LegacyApps;

  /** What happened recently across every device, for the activity widget. See lib/activity.ts. */
  activity!: ActivityLog;

  override async onInit(): Promise<void> {
    // Startup is where most of the resident memory arrives; a line every 5 s for two minutes says which step brings it.
    this.log(`[app] before this app's modules loaded${memorySuffix(bootMemory)}`);
    this.log(`[app] startup memory${memorySuffix()}`);
    const startupTrace = this.homey.setInterval(() => this.log(`[app] startup memory${memorySuffix()}`), 5_000);
    this.homey.setTimeout(() => this.homey.clearInterval(startupTrace), 120_000);
    // Which code holds the heap that startup leaves behind.
    void sampleHeap(60_000, (lines) => lines.forEach((line) => this.log(`[heap] ${line}`)));
    if (!capYoungGeneration()) this.log("[app] could not cap the young generation; memory is left to V8");
    // mqtt.js builds 65,536 two-byte Buffers on its first packet: measured 6.6 MB of heap, 10.75 MB of RSS.
    // shortcut: reaches into the SDK's own dependency, drop once the SDK connects with `writeCache: false`.
    await import("mqtt-packet")
      .then((packet) => { packet.default.writeToStream.cacheNumbers = false; })
      .catch((err: unknown) => this.log("[app] could not turn the MQTT number cache off", err));
    this.registry = new Registry(this);
    this.activity = new ActivityLog();
    // TODO: drop `legacyFiles` in the release after the one that moves the session into settings.
    this.session = new Session({
      app: this as unknown as SessionHost,
      legacyFiles: {
        session: path.join("/userdata", "eufy-session.json"),
        push: path.join("/userdata", "eufy-push.json"),
      },
    });
    process.on("unhandledRejection", this.onUnhandledRejection);

    // Re-attach the event fan-out whenever a login produces a client, including after a re-auth.
    this.session.onChange((status) => {
      if (status.state !== AuthState.Ok || !this.session.client) {
        // Shut while a sign-in is pending or gone, so a device arriving now waits for the NEXT
        // client rather than being handed one that is being replaced under it.
        this.ready.shut();
        return;
      }
      this.registry.attach(this.session.client);
      this.onSignedIn().catch((err: unknown) => this.error(err));
    });

    if (this.session.credentials()) {
      // Fire-and-forget: a Homey app must finish onInit promptly, and login can wait on 2FA forever.
      this.session
        .login()
        .catch((err: unknown) => this.error("[app] initial login failed", err));
    } else {
      this.log("no credentials yet — pair a device to sign in");
    }

    // Warmed now so the first pair view reads it from cache rather than waiting on the network. The
    // result decides one screen's wording, so a failure is logged at most and never surfaced.
    this.legacyApps = new LegacyApps({ homey: this.homey });
    this.legacyApps
      .refresh()
      .then((found) => {
        if (!found.length) return;
        const named = found.map((app) => `${app.name} ${app.version ?? ""}`.trim()).join(", ");
        this.log(`superseding ${named} on this Homey`);
      })
      .catch((err: unknown) => this.error("[app] could not look for the older eufy apps", err));

    this.registerWidgets();
    // One egress for every camera that has no station-served RTSP — a port is a visible, shared thing
    // and one is enough. Nothing is opened until a viewer arrives; see lib/live-egress.ts.
    this.liveEgress = new LiveEgress((message) => this.log(message));
    this.startStreamHost();

    // The zero point. Every later reading is only meaningful against what the app costs before a
    // camera has streamed anything.
    // Tripwire for docs/investigations/malloc-arenas.md: prints "unset" today because Homey's
    // env.json never reaches process.env — a value here means the platform started injecting one.
    this.log(
      `Anker Eufy app initialised${memorySuffix()} — MALLOC_ARENA_MAX=${process.env.MALLOC_ARENA_MAX ?? "unset"} — libc ${libc()}` +
        ` — optimized bytecode capped at ${MAX_OPTIMIZED_BYTECODE_SIZE} B` +
        ` — Node ${process.version} ${process.arch}, Homey ${this.homey.version}, generation ${(this.homey as { platformVersion?: number }).platformVersion ?? "unreported"}`,
    );
    this.startReclaim();
  }

  /**
   * Move live pulls into a child process, whose memory the platform does not count against this app.
   *
   * On wherever children may run, so everywhere but Homey Cloud. It signs a second client in on the
   * same account and opens its own connection to a station; a worker that will not start hands the
   * streams back to this process (lib/stream-host.ts), which is what Homey Cloud always does.
   */
  private startStreamHost(): void {
    if (isCloud(this.homey)) return;
    const names = this.clientOptions();
    this.streamHost = new StreamHost({
      start: () => fork(fileURLToPath(new URL("./lib/stream-worker.js", import.meta.url)), [], { serialization: "advanced" }),
      init: () => {
        const init = this.session.workerInit();
        return init && { ...init, options: { ...init.options, phoneModel: names.phoneModel, accountName: names.accountName } };
      },
      saveSession: (record) => this.homey.settings.set(Session.SESSION_KEY, record),
      inProcess: this.liveEgress!,
      log: (message) => this.log(message),
    });
    this.homey.settings.on("set", (key: string) => {
      if (key === Session.SESSION_KEY) this.streamHost?.sessionChanged(this.homey.settings.get(key) as object | null);
    });
    this.log("[stream-worker] it starts with the first camera that needs a P2P pull");
  }

  /**
   * Force a collection whenever heap plus off-heap has climbed, so garbage does not sit in RSS.
   *
   * V8 will not collect by itself at these sizes (see {@link Reclaim}), and what it leaves lying is
   * resident memory the platform's 150 MB limit counts. Started from `onInit`, before login, because
   * resolving an account is the steepest climb the app makes. Says so once when the runtime will not
   * hand a collector over, and then does nothing.
   */
  private startReclaim(): void {
    const collect = collector();
    if (!collect) {
      this.log("[app] no forced collection on this runtime; memory is left to V8");
      return;
    }
    const reclaim = new Reclaim(RECLAIM_STEP_MB, RECLAIM_GAP_MS);
    this.reclaimTimer = this.homey.setInterval(() => {
      try {
        if (!reclaim.due(memory(), Date.now())) return;
        collect();
        reclaim.collected(memory(), Date.now());
      } catch (err) {
        this.homey.clearInterval(this.reclaimTimer);
        this.error("[app] forced collection failed; stopped", err);
      }
    }, RECLAIM_CHECK_MS);
  }

  /**
   * Log memory on a new high-water mark and, between those, once every {@link MEMORY_LINE_MS}.
   *
   * A Homey Pro app is killed on a memory limit with no indication of what grew. The high-water marks
   * print a staircase when something leaks, timestamped against everything else in the log. A
   * diagnostic report carries only the tail of the log, though, and the marks a stable start-up prints
   * have scrolled out of it within hours; the periodic line keeps a reading in every tail.
   *
   * A high-water line also goes to stderr. That is where "The app has crashed" lands, and a report's
   * stderr reaches back days where its stdout reaches back hours, so the staircase sits beside the
   * crashes it explains.
   */
  private readonly memoryTrail = new MemoryTrail(MEMORY_STEP_MB, MEMORY_LINE_MS);
  private memoryReadFailed = false;

  /**
   * Track whichever number the PLATFORM would kill this app on, not the one that is easiest to read.
   *
   * This used to watch heap-plus-off-heap alone, and that is how a crash went unexplained: a Homey Pro
   * 2026 reached "Memory Warning Limit Reached" while the last line this printed said 37 MB, sampled
   * five times over the intervening two and a half minutes without ever moving. The growth was real and
   * simply not in V8's accounting — see docs/investigations/malloc-arenas.md, and the
   * `MALLOC_ARENA_MAX` reading on the init line above.
   *
   * So the trail follows **RSS**, which Athom have confirmed is what the watchdog kills on, then the
   * cgroup as a stand-in for a host that will not report RSS from inside its own process (this one),
   * and only then the V8 pair ({@link trackedMb}). Every number that was readable goes in the line
   * either way, so the one that moved is visible rather than inferred.
   *
   * None of the three is the watchdog's own reading. `homey api apps get-app-usage --id com.eufy --json`
   * is, and it is the number to compare a line here against when one of these looks wrong.
   *
   * Never throws: it runs from the refresh timer, where a throw would end the app. `memory()` does not
   * throw, and anything else that does is logged once and the reading skipped.
   */
  private noteMemory(): void {
    try {
      const line = this.memoryTrail.note(memory(), Date.now());
      if (!line) return;
      this.log(`[app] ${line.text}`);
      if (line.high) this.error(`[app] ${line.text}`);
    } catch (err) {
      if (this.memoryReadFailed) return;
      this.memoryReadFailed = true;
      this.error("[app] memory reading failed", err);
    }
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

    // One try per widget, not one for all of them. While a stale `getWidget('camera')` was still in
    // here — the camera widget went with the in-app media path — it threw first and took the guard
    // picker down with it, on every start, silently apart from one error line. A widget that is not
    // installed is not a reason to leave an installed one unwired. `test/widgets.test.ts` keeps this
    // list and `widgets/` in step, so the stale entry cannot come back.
    for (const [widget, setting, drivers] of [
      ["guard", "station", ["station"]],
      ["vacuum", "vacuum", ["vacuum"]],
      ["lock", "lock", ["lock"]],
      ["snapshot", "camera", ["camera", "doorbell"]],
      ["quickresponse", "doorbell", ["doorbell"]],
      ["scenes", "vacuum", ["vacuum"]],
      ["lights", "light", ["light"]],
      ["cameras", "camera1", ["camera", "doorbell"]],
      ["cameras", "camera2", ["camera", "doorbell"]],
      ["cameras", "camera3", ["camera", "doorbell"]],
      ["cameras", "camera4", ["camera", "doorbell"]],
      ["mower", "mower", ["mower"]],
      ["vacuummap", "vacuum", ["vacuum"]],
      ["vacuumsettings", "vacuum", ["vacuum"]],
      ["activity", "device", ["camera", "doorbell", "station", "sensor", "lock", "keypad", "light", "display", "vacuum", "mower"]],
    ] as const) {
      try {
        dashboards
          .getWidget(widget)
          .registerSettingAutocompleteListener(setting, pick([...drivers]));
      } catch (err) {
        this.error(`[app] could not register the ${widget} widget picker`, err);
      }
    }

    // The light widget's favourites come from the account's effect gallery, the same list the *Play a
    // light effect* Flow card offers — not from a device, so they sit outside the table above.
    for (const [widget, setting] of [
      ["lights", "effect1"],
      ["lights", "effect2"],
      ["lights", "effect3"],
      ["lights", "effect4"],
      ["lights", "effect5"],
      ["lights", "effect6"],
    ] as const) {
      try {
        dashboards
          .getWidget(widget)
          .registerSettingAutocompleteListener(setting, (query) => this.lightEffectChoices(query));
      } catch (err) {
        this.error(`[app] could not register the ${widget} widget's ${setting} picker`, err);
      }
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
        if (!eufy) throw new Error("not signed in");
        return await eufy.api.getFaces();
      },
      resolve: async (ids) => {
        const eufy = this.client;
        if (!eufy) throw new Error("not signed in");
        return await eufy.api.getFacesByIds([...ids]);
      },
      stations: async () => {
        const eufy = this.client;
        if (!eufy) throw new Error("not signed in");
        const rows: StationFace[] = [];
        // Sequentially: each station is its own P2P session and the SDK allows one table read per
        // session, so a fleet read in parallel is a fleet of connects at once for no gain.
        for (const station of stationsOf((await this.accountDevices()) ?? [])) {
          try {
            rows.push(...(await eufy.getStationFaces(station)));
          } catch (err) {
            // Serials are not logged: one station refusing its table is the fact, and the next
            // station's rows still count.
            this.log("[faces] a station did not answer its roster", err);
          }
        }
        return rows;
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
   * The light-effect rows the *Play a light effect* Flow card and the light widget's favourites offer,
   * filtered by what the user has typed: gallery names only, each once — see
   * {@link namedEffectChoices}.
   */
  async lightEffectChoices(query: string): Promise<{ id: string; name: string }[]> {
    return namedEffectChoices(await this.lightEffects(), query);
  }

  /** The gallery size the truncation note last went out for — see {@link lightEffectDomain}. */
  private truncationNoted?: number;

  /**
   * The option domain for a light's EFFECT PICKER — the whole account gallery, as Homey `values`.
   *
   * The picker both shows the running effect by name and selects the next one, so the domain has to
   * carry every id the capability can hold as well as every one a person may choose:
   *
   *   - The seed entry (`"0"`) first, because the light reports `0` when nothing is playing and an
   *     enum value outside the domain is rejected. Localised here, where the manifest's copy of it
   *     cannot be — see `CATALOG_SEED`.
   *   - Every BUILDABLE gallery entry. `setEffect` refuses one whose definition it cannot turn into
   *     wire fields, so offering it would let a person pick something that then fails — the same
   *     filter `lightEffectChoices` applies to the Flow autocomplete. Titled through
   *     {@link effectLabels}, because the gallery repeats a name across ids and a row a person cannot
   *     tell apart from the one above it is not a choice.
   *   - `running`, when the gallery does not carry it: the run IS playing something, and naming it
   *     after itself beats a picker that cannot show the state the device reports.
   *
   * Bounded by {@link MAX_EFFECT_OPTIONS}, which is set above the largest gallery counted so far, so
   * this slice is a backstop rather than something a real account meets. Sorted by name BEFORE the
   * slice, so the list reads alphabetically rather than by catalog id — and so a cap that ever did
   * bite would cut by name, not by usefulness.
   */
  async lightEffectDomain(running?: number): Promise<CapabilityOption[]> {
    const effects = await this.lightEffects();
    // Built once per catalog: every light asks on every refresh, and the answer only changes with it.
    if (this.effectDomain?.effects !== effects) this.effectDomain = { effects, offered: this.buildEffectDomain(effects) };
    const offered = this.effectDomain.offered;
    // The reported effect last, and only when nothing above already names it.
    if (running !== undefined && Number.isFinite(running)) {
      const id = String(running);
      if (!offered.some((o) => o.id === id)) return [...offered, { id, title: { en: `Effect ${id}` } }];
    }
    return offered;
  }

  private effectDomain?: { effects: LightEffectSummary[]; offered: CapabilityOption[] };

  private buildEffectDomain(effects: LightEffectSummary[]): CapabilityOption[] {
    const seed = [{ id: NO_CATALOG_ENTRY, title: { en: this.homey.__("light.no_effect") } }];
    const buildable = effects.filter((e) => e.buildable);
    const labels = effectLabels(buildable);
    const entries = buildable
      .map((e) => ({ id: String(e.lightId), title: { en: labels.get(e.lightId) ?? `Effect ${e.lightId}` } }))
      .sort((a, b) => a.title.en.localeCompare(b.title.en));
    const offered = [...seed, ...entries.slice(0, MAX_EFFECT_OPTIONS)];
    // ONCE per catalog size. This runs on every light refresh — every thirty seconds, plus once per
    // realtime event — and a line saying the gallery is still the size it was thirty seconds ago
    // pushes the rest of the log off the screen. A gallery that grows or shrinks says so again.
    if (entries.length > MAX_EFFECT_OPTIONS && this.truncationNoted !== entries.length) {
      this.truncationNoted = entries.length;
      this.log(`[light] effect catalog has ${entries.length} buildable entries; offering ${MAX_EFFECT_OPTIONS}`);
    }
    return offered;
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

  /** The account's device list, read once per client — see {@link accountDevices}. */
  private accountList?: { client: EufyMega; devices: Promise<readonly EufyDevice[] | undefined> };

  /**
   * Every device on the signed-in account, or `undefined` when the list cannot be read.
   *
   * Read once per client and shared: every device asks at bring-up, and `getDevices()` is a cloud
   * round trip per house. A failed read is not kept, so the next caller asks again.
   */
  accountDevices(): Promise<readonly EufyDevice[] | undefined> {
    const client = this.client;
    if (!client) return Promise.resolve(undefined);
    if (this.accountList?.client !== client) {
      const devices = client.getDevices().catch((err: unknown) => {
        this.error("[app] could not read the account's devices", err);
        if (this.accountList?.client === client) this.accountList = undefined;
        return undefined;
      });
      this.accountList = { client, devices };
    }
    return this.accountList.devices;
  }

  /**
   * Open once this app can bring a device up: signed in, with the realtime channels given their
   * chance. Shut again by every sign-in that has yet to land. See {@link whenReady}.
   */
  private readonly ready = new ReadyGate<EufyMega>();

  /**
   * Wait until this app can bring a device up.
   *
   * `onInit` cannot await the login — a Homey app has to return promptly and a sign-in can wait on a
   * 2FA code forever — so it is fired and forgotten, and Homey initialises every device while it is
   * still in flight. A device that read {@link client} at that moment found nothing and gave up,
   * leaving its whole capability set to be installed later by {@link reconnectDevices}: the bring-up
   * anyone could see was the SECOND one, and the first had done nothing at all.
   *
   * So a device waits here instead. The gate opens where {@link onSignedIn} finishes preparing —
   * after the realtime wait, not merely when a client exists — because a device resolved before its
   * realtime channels are up is the empty tile that wait was added for.
   *
   * `undefined` means there is nothing to wait for: never configured, signed out, or a login that
   * did not land inside the budget. The caller shows the device as unavailable, exactly as it did
   * before.
   */
  async whenReady(ms = READY_WAIT_MS): Promise<EufyMega | undefined> {
    // No credentials is a settled answer, not a slow one. Waiting out the budget for a login nobody
    // has asked for would only delay every device saying what it already knows.
    if (!this.session?.credentials()) return undefined;
    return this.ready.wait(ms, this.homey);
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
   *
   * Its log lines carry no serial: the camera that asked logs its own outcome under its name.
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
          : "[rtsp] no reported RTSP URL (no P2P push, no record)",
      );
      return url;
    } catch (err) {
      this.error("[app] could not read a reported RTSP URL", err);
      return undefined;
    }
  }

  /**
   * Carry the SDK's own log into Homey's.
   *
   * Without this the SDK falls back to its `noopLogger` and says NOTHING — which is how a sign-in
   * that fails on a header the app never sees looked like a mystery. `warn` and `error` are 14 call
   * sites between them across the whole SDK, so they are always carried.
   *
   * `debug` is 59 sites and **42 of them are in the P2P transport**, on paths that run per frame. It
   * is carried only while no session has been established — the window where a login is decided, and
   * the window in which none of those 42 can fire, because there is no stream to frame. Once the
   * session is `ok` it is dropped, so a watched camera cannot bury the log. That is a deliberate
   * trade: the levels that never flood are unconditional, and the one that would is bounded by the
   * state that makes flooding possible.
   *
   * The one `debug` line carried after login is the SDK's live-start trace (`LIVE_TRACE_MESSAGE`).
   * A live view only starts once the session is `ok`, so it is the only record of why a camera that
   * never sent a frame failed to start: whether the start went out, at which encryption level, and
   * whether the device acknowledged it. Each record is a bounded, identity-free startup phase, and
   * the keepalive record that repeats for a stream's lifetime is held by the repeat filter like any
   * other repeating line.
   */
  private sdkLogger(): { debug: (m: string, ...a: unknown[]) => void; info: (m: string, ...a: unknown[]) => void; warn: (m: string, ...a: unknown[]) => void; error: (m: string, ...a: unknown[]) => void } {
    // Every level lands in Homey's log the same way; what differs is the prefix, and whether a line
    // that has been said already is said again — see lib/log-repeat.ts.
    const relay =
      (prefix: string, keyOf: (args: readonly unknown[]) => readonly unknown[] = (args) => args) =>
      (message: string, ...args: unknown[]): void => {
        const line = this.sdkRepeats.admit(`${prefix} ${message}`, keyOf(args));
        if (line !== undefined) this.log(line, ...args);
      };
    const debug = relay("[sdk]");
    // Trace records share one message, so they are told apart by step and station — see `traceKey`.
    const trace = relay("[sdk]", traceKey);
    return {
      debug: (message, ...args) => {
        if (message === LIVE_TRACE_MESSAGE) trace(message, ...args);
        else if (this.session?.state !== AuthState.Ok) debug(message, ...args);
      },
      info: relay("[sdk]"),
      warn: relay("[sdk] warn:"),
      // NOT collapsed. A repeated warning is a condition; a repeated error is the app telling
      // someone what broke, and the second one may carry the detail the first did not.
      error: (message, ...args) => this.error("[sdk]", message, ...args),
    };
  }

  /**
   * Holds the SDK's repeating lines down to one every few minutes — see lib/log-repeat.ts.
   *
   * One filter for the whole app, and it outlives the client: `clientOptions()` builds a fresh logger
   * for every client the session constructs, and a re-login is exactly when a channel that has been
   * failing all along starts over.
   */
  private readonly sdkRepeats = new RepeatFilter({ capacity: 256 });

  /**
   * SDK options this app imposes, merged into the client the session builds.
   *
   * `phoneModel` and `accountName` are the same name from lib/identity.ts, spent on the two places
   * eufy shows one. `phoneModel` is the device this install signs in as, so the account's
   * trusted-device list says "Homey" instead of the SDK's default random phone model — applied here,
   * at client build, so it takes effect on the login itself. `accountName` is who a command is
   * attributed to: the station's own record of who armed it, sounded its siren or worked a lock. It
   * defaults in the SDK to the account e-mail's local-part, which reads in the eufy app as the
   * account holder doing it by hand — the one thing the history cannot then tell apart from a Flow.
   */
  clientOptions(): Record<string, unknown> {
    const name = trustedDeviceName(this.homey.settings);
    return {
      logger: this.sdkLogger(),
      phoneModel: name,
      accountName: name,
      pollMs: this.pollMs,
      // Tie the SDK's read-through cache to the user's poll interval, so the refresh loop below
      // pushes state often without ever fetching from the cloud more often than they asked for.
      cacheTtlMs: this.readLagMs,
    };
  }

  /** The cloud poll interval the user set, or the default; `0` turns polling off. */
  private get pollMs(): number {
    const configured = this.numberSetting("pollMs");
    return configured !== undefined && configured >= 0 ? configured : DEFAULT_POLL_MS;
  }

  /**
   * The longest a value read through the SDK can trail the device: the lifetime of its read-through
   * cache, which is the poll interval, or the default interval when polling is off.
   */
  get readLagMs(): number {
    return this.pollMs > 0 ? this.pollMs : DEFAULT_POLL_MS;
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
    // Before `reconnectDevices`, not instead of it: a device held in `onInit` since app start is
    // released here and brings ITSELF up, and the loop below then finds that bring-up already in
    // flight and joins it. Which of the two gets there first stops mattering — the work happens once.
    if (eufy) this.ready.release(eufy);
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

      const devices = (await this.accountDevices()) ?? [];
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
          await refresh.call(device).catch((err: unknown) => this.error(err));
      }
    }
  }

  /** Re-resolve every paired device against a freshly built client. */
  async reconnectDevices(): Promise<void> {
    for (const driver of Object.values(this.homey.drivers.getDrivers())) {
      for (const device of driver.getDevices()) {
        const connect = (device as { connect?: () => Promise<void> }).connect;
        if (typeof connect === "function")
          await connect.call(device).catch((err: unknown) => this.error(err));
      }
    }
  }

  override async onUninit(): Promise<void> {
    process.off("unhandledRejection", this.onUnhandledRejection);
    this.homey.clearInterval(this.reclaimTimer);
    // The egress owns a listening socket and however many P2P pulls are live; an app that goes away
    // without closing them leaves cameras streaming to nobody.
    this.streamHost?.close();
    this.liveEgress?.close();
    this.registry?.detach();
    await this.session?.destroy();
  }
}

// Homey instantiates the default export.
/** Which C library allocates for this process: glibc keeps freed memory, musl hands it back sooner. */
function libc(): string {
  try {
    const { header } = process.report.getReport() as { header?: { glibcVersionRuntime?: string } };
    return header?.glibcVersionRuntime ? `glibc ${header.glibcVersionRuntime}` : "not glibc";
  } catch {
    return "unknown";
  }
}

export default EufyApp;
