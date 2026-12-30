/**
 * The base every eufy Homey device extends.
 *
 * A driver's `device.js` is thin on purpose: the behaviour is the same for a camera, a lock and a
 * mower, because the SDK reports what each one exposes and this class renders that. A driver only
 * overrides where the Homey device CLASS genuinely differs — a doorbell's press, a station's guard
 * mode — never to name a eufy parameter.
 */

import Homey from 'homey';
import {
  CapabilityNotSupportedError,
  unreflectedMembers,
  type Device as EufyDevice,
  type EufyMega,
  type PtzPreset,
  type PtzPresetActions,
  type QuickResponse,
  type VacuumMapSnapshot,
  type VacuumScene,
} from '@mega-yfue/eufy-sdk';
import {
  CATALOG_SEED,
  COMMAND_CAPABILITIES,
  awaitedWrites,
  NO_CATALOG_ENTRY,
  actionArguments,
  capabilitiesFor,
  capabilityDiff,
  commandBindingFor,
  deviceDomainFor,
  domainKey,
  installedDomain,
  readValue,
  alarmNext,
  alarmTypes,
  resolveAction,
  stopAlarmTypes,
  supersededVariants,
  withheldInstalled,
  guardModeRefusedInstalled,
  modelRefusedInstalled,
  catalogRefusedInstalled,
  resumeUnseenWindow,
  unseenWindowToStore,
  unseenInstalled,
  describedByReportsAlone,
  UNSEEN_AFTER_MS,
  shadowedInstalled,
  offersGuardMode,
  hostRefusedInstalled,
  variantBaseOf,
  customIdFor,
  localTime,
  houseModeOf,
  HOUSE_MODE_KEY,
  type Binding,
  type DeviceDomains,
} from './capability-map.js';
import { BATTERY_TEMPERATURE_TITLE } from './titles.js';
import { everAlive, reachability, shouldMarkSeen, silenceReason } from './availability.js';
import { answersForItself, ownsItsSession, stationProof, type CoveredDevice, type SessionLike, type StationProof } from './station-liveness.js';
import {
  AlarmLatch,
  DEFAULT_CLEAR_SECONDS,
  clearSecondsFrom,
  detectionsToReset,
  presentedDetection,
} from './detection.js';
import { colorWrite } from './color.js';
import { isPerson, personClaimFrom, type SeenPerson } from './faces.js';
import {
  LOCK_WARNING_TOKEN,
  PERSON_TOKEN,
  VALUE_ARG,
  anyDetectionIdFor,
  clientTriggersFor,
  eventCardFires,
  hasAnyDetectionCard,
  hasTriggerCard,
  isDetection,
  lockWarningOf,
  triggerIdFor,
  valueCardFor,
  valueEntered,
  type ClientAction,
  type ClientQuestion,
  type ClientTrigger,
  type ClientTriggerKind,
  type OfferedAction,
  type ValueCard,
} from './flow.js';
import { writeUnprefixed, type Logger } from './log.js';
import { runGuarded } from './op-guard.js';
import { listedPasscodes, passcodesAfter, type AddedPasscode } from './passcodes.js';
import { presetChoices, type PresetChoice } from './ptz-presets.js';
import { quickResponseChoices, type QuickResponseChoice } from './quick-responses.js';
import { filterRoomChoices, rememberedRoomsOf, roomChoicesOf, roomCleanOf, sceneMapIdOf, type RoomChoice } from './rooms.js';
import { SCENE_DP, sceneChoices, sceneQuery, type SceneChoice } from './scenes.js';
import { SingleFlight } from './single-flight.js';
import { isLapsedVital } from './smart-sock.js';
import { accepts, chosenValue, valueChoices, type ValueChoice } from './value-domain.js';
import { withTimeout, type TimeoutClock } from './with-timeout.js';
import { ALWAYS_ON_SETTING, DETECTION_CLEAR_SETTING, RETIRED_PREFERENCES } from './preferences.js';
import type { Tile } from './routing.js';
import { activityKind } from './activity.js';
import { describeBizMessage, describeMap, describeMapFrame, drawMap, holdMap, mapVersion, rememberedMapOf, zoneOf, type MapStreamFrame, type RememberedMap } from './vacuum-map.js';
import { isCloud } from './platform.js';
import type { EufyApp } from '../app.js';
import { WriteHold } from './write-hold.js';

/**
 * How long an SDK operation may run before the app stops waiting on it.
 *
 * A P2P command to an offline or slow device can sit unresolved indefinitely; a Flow action or a tile
 * tap that awaits it would hang with it. This is the app-side bound — generous, because a battery
 * camera has to wake before it answers, but finite, so a dead device fails fast and cleanly instead of
 * leaving a Flow spinning.
 */
const OPERATION_TIMEOUT_MS = 20_000;

/** The station's guard-mode capability, written through {@link EufyDeviceBase.writeHouseMode}. */
const GUARD_MODE_ID = customIdFor(...(HOUSE_MODE_KEY.split('.') as [string, string]));

/**
 * How long a list asked of a device for a Flow picker (quick responses, saved positions) is reused.
 *
 * Long enough to cover one session in the Flow editor, where the autocomplete asks on every keystroke
 * and each ask would otherwise wake the device; short enough that an entry added in the eufy app
 * shows up the next time the card is opened.
 */
const PICKER_CACHE_MS = 60_000;

/** How long after a doorbell's person detection its event record is watched for a name, and how often. */
const RECORD_WAIT_MS = 60_000;
const RECORD_POLL_MS = 10_000;

/** How far before the push a recording may have started and still belong to it. */
const RECORD_LEAD_MS = 30_000;

/** The device-store key holding the passcodes added from Homey — see lib/passcodes.ts. */
const PASSCODES_STORE = 'passcodes';

/**
 * How long a scene autocomplete waits for a robot to answer a scene-list query. A T2351 answers within
 * about two seconds; a robot that does not answer at all leaves the picker empty after this wait.
 */
const SCENE_QUERY_WAIT_MS = 3_000;

/**
 * The device-store key holding the last scene list the robot reported.
 *
 * A robot publishes DP 180 at boot and when a scene changes, and the SDK holds it in memory only, so
 * after an app restart a robot that stayed powered has reported nothing to read until a scene changes.
 * The remembered list is what it last said; a scene deleted while the app was down is refused by the
 * robot when started, and replaced in the list the next time the robot reports.
 */
const SCENES_STORE = 'scenes';

/**
 * The device-store key the robot's last drawn map is kept under — see lib/vacuum-map.ts
 * `RememberedMap`. The SDK holds the map in memory only and a robot publishes it while it works, so
 * after an app restart a docked robot has no map to draw until its next run; the remembered one is
 * what it showed last. Written when the drawn map changes, replaced by the next one the robot sends.
 */
const MAP_STORE = 'map';

/** How long the room picker waits for a room list after asking the robot for its map. */
const MAP_WAIT_MS = 4_000;

/** The least time between two asks for the map — the picker calls in on every keystroke. */
const MAP_ASK_INTERVAL_MS = 30_000;

/**
 * The device-store key the robot's last room list is kept under, as {@link RoomChoice} rows. Kept for
 * the same reason as {@link MAP_STORE}: the list arrives on the map stream, which a docked robot does
 * not send, so after an app restart the room picker would otherwise be empty until the next run.
 */
const ROOMS_STORE = 'rooms';

/** The store key of the {@link UNSEEN_AFTER_MS} window while it runs (`StoredUnseenWindow`). */
const UNSEEN_WINDOW_STORE = 'unseenWindow';

/**
 * How long a received scene report is answered without asking the robot again. The Flow autocomplete
 * calls in on every keystroke, and one answer covers a picker being typed into.
 */
const SCENE_REPORT_FRESH_MS = 10_000;

/** How often the held scene list is re-read while a scene-list query is outstanding. */
const SCENE_QUERY_POLL_MS = 250;

/**
 * The last scene-list `seq` sent, seeded from the clock. A robot ignores a `seq` it has already answered,
 * so a restarted app must not start again from a number an earlier run used.
 */
let sceneQuerySeq = Math.floor(Date.now() / 1000) % 0x7fffffff;

/** How a station's proof of life reads in the log. See lib/station-liveness.ts. */
const PROOF_WORDING: Readonly<Record<StationProof['source'], string>> = {
  p2p: 'its P2P session is up',
  online: 'eufy reports it online',
  relayed: 'a device it covers is reporting',
};

/**
 * The wait after the first retry of a failed bring-up, doubled per retry up to the cloud poll interval.
 * A retry fetches the account's device list, and a device removed from the account fails every one.
 */
const RETRY_MIN_MS = 60_000;

/**
 * How long a device is held back while its capability set settles, before it is offered to the user.
 *
 * A device's capabilities are reconciled from `describe().details`, and those are EVIDENCE-GATED: the
 * SDK installs a read only once the device has actually reported the parameter behind it. A unit
 * whose state arrives over its realtime wire therefore resolves thin and fills in over the following
 * seconds — which, without this, the user watches happen: the tile appears, then rows arrive one pass
 * at a time and the layout jumps under whatever they were reaching for.
 *
 * So `connect()` holds the device unavailable until the set stops moving. Two bounds rather than one,
 * because a single deadline cannot serve both devices it has to serve.
 *
 * {@link SETTLE_QUIET_BUDGET_MS} is how long to keep waiting after the LAST change — the bound that
 * decides when a device has plainly finished. {@link SETTLE_CEILING_MS} is the hard stop, for a device
 * that never stops reporting at all.
 *
 * A single 8-second deadline was too short in practice and could not be lengthened safely. Six cameras
 * coming up together were still installing capabilities SIXTEEN seconds in — the machine was under
 * enough load to warn about CPU, and every `addCapability` is a round trip — so the wait expired while
 * the set was still growing and the rest landed on a tile the user could already touch, which is the
 * whole thing this was built to prevent. Raising the single number instead would have held back the
 * bare devices too: one with nothing to report agrees with itself on every pass and would have waited
 * out the full new deadline for a set that was never going to change.
 *
 * Extending on CHANGE separates the two. A device that is done leaves after one quiet budget; one that
 * keeps widening is held for as long as it keeps widening; and the ceiling means neither can hang.
 */
const SETTLE_CEILING_MS = 45_000;

/**
 * How long to keep waiting after the last change to the capability set.
 *
 * Long enough that a realtime report landing just after a quiet pass still counts as "still filling
 * in" rather than starting the device's visible life over. Several quiet intervals, so a device whose
 * reports arrive in bursts is not released between two of them.
 */
const SETTLE_QUIET_BUDGET_MS = 4_000;

/**
 * How long the capability set must stay unchanged to count as settled.
 *
 * One quiet pass is the signal, not a fixed wait: a device that is already complete — every one that
 * has been paired a while — costs exactly this much and is then available, while one still filling in
 * keeps looping until it stops. Short enough to read as "a moment", long enough that two reports
 * arriving back to back do not each count as a settled set.
 */
const SETTLE_QUIET_MS = 750;

/**
 * How long the colour axes are gathered before one `setColor` goes to the light.
 *
 * A colour is ONE act on the user's side and two capability writes on the wire: Homey's picker sets
 * `light_hue` and `light_saturation` as separate calls, milliseconds apart. Without a debounce window
 * the listener runs once per axis, and the axis that did not arrive in that call has to be read back
 * off the capability — where it is still the value the light had BEFORE the user touched it, because
 * Homey commits a capability only once its listener resolves.
 *
 * So the two calls disagreed and the second one won: picking green sent green, then immediately sent
 * the old hue at the new saturation. The light ended on the wrong colour, the capability was by then
 * correct, and setting the same colour a second time worked — which is exactly what it looked like
 * from the app. Gathering both axes into one call is what makes the first attempt the right one.
 *
 * 500 ms is the SDK's own figure for this listener. It also bounds a drag across the colour wheel to
 * one write when the finger stops, rather than a write per frame at a cloud round trip each.
 */
const COLOR_DEBOUNCE_MS = 500;

export class EufyDeviceBase extends Homey.Device {
  sn!: string;
  /** Homey capability id → where its value comes from. */
  bindings: Map<string, Binding> = new Map();
  dev?: EufyDevice;
  /**
   * Whether this unit's guard mode is offered — see {@link offersGuardMode}. Decided once per bring-up
   * from the account's topology; `undefined` until then, or when the topology could not be read.
   */
  private guardMode?: boolean;
  /**
   * Capability id → the last writable binding seen for it: what its listener writes through.
   *
   * Kept across reconciles rather than read off {@link bindings}, which a pass that described the
   * device thinly replaces without the entry while the control on the tile stays the same control.
   */
  private writeListeners?: Map<string, Binding>;
  /** Capability ids with a listener registered — see {@link listen}. */
  private listening?: Set<string>;

  /** The app, typed — `this.homey.app` is `unknown` to the Homey types. */
  protected get eufyApp(): EufyApp {
    return this.homey.app as unknown as EufyApp;
  }

  /**
   * Log as this device's NAME, and as nothing else.
   *
   * `SimpleClass` prefixes a device's lines with the chain that owns it — `[ManagerDrivers]
   * [Driver:camera] [Device:<uuid>]` — and nothing in the SDK composes that prefix, so it cannot be
   * shortened. What it can be is unused: these write through the APP's logger, which sits at the top
   * of that chain with nothing in front of it. Same timestamp, same level, same destination, and in
   * front of the line the one thing a reader can act on — "adding capability volume_mute" identified
   * by the camera it happened to, not by a uuid nobody can match to anything. See lib/log.ts.
   *
   * `getName()` is guarded because a logger that throws turns an error being reported into an error
   * being raised, and several of these run inside catch blocks.
   */
  override log(...args: unknown[]): void {
    writeUnprefixed('log', this.homey.app, this.prefixed, this.labelled(args));
  }

  override error(...args: unknown[]): void {
    writeUnprefixed('error', this.homey.app, this.prefixed, this.labelled(args));
  }

  /** `SimpleClass`'s own logger, chain and all — what a line falls back to before the app is there. */
  private get prefixed(): Logger {
    return { log: (...args) => super.log(...args), error: (...args) => super.error(...args) };
  }

  /** `args` with the device's name in front, or unchanged when there is no name to be had. */
  private labelled(args: unknown[]): unknown[] {
    try {
      const name = this.getName();
      return name ? [`[${name}]`, ...args] : args;
    } catch {
      return args;
    }
  }

  /**
   * The tile this device is paired into.
   *
   * Its driver and its category are the same thing — `accepts()` is exactly the test that the routing
   * table names this tile — so one accessor answers both what the unit IS (which capabilities it gets)
   * and whose Flow cards exist for it.
   */
  protected get tile(): Tile {
    return this.driver.id as Tile;
  }

  /**
   * Register the device and start its bring-up, WITHOUT waiting for it.
   *
   * Homey draws a device whose `onInit` has not resolved as a greyed "Device Unavailable" tile with no
   * reason, so awaiting {@link connect} here — which waits up to the app's login budget and then for
   * the capability set to settle — held every device in that state for the length of an app start,
   * and the "setting up" warning raised below could not be seen. Returning promptly lets the warning
   * show; the `preparing` gate keeps the half-built surface from being published.
   *
   * Availability is persisted by Homey across app restarts, so a device left unavailable by the
   * previous run (a silence, a sign-in that was missing) would still come back greyed out under the
   * warning. It is cleared here, and the bring-up decides again: every exit from it either announces
   * the device available or marks it unavailable with the reason, and a bring-up that throws is
   * marked unreachable here, as the rejected `onInit` it used to be was by Homey.
   */
  override async onInit(): Promise<void> {
    this.sn = (this.getData() as { sn: string }).sn;
    this.bindings = new Map();

    await this.setAvailable().catch((err: unknown) => this.error(err));
    await this.setWarning(this.homey.__('status.preparing')).catch((err: unknown) => this.error(err));

    this.eufyApp.registry.register(this.sn, this);
    this.registerWriteListeners();
    void this.connect().catch(async (err: unknown) => {
      this.error('bring-up failed', err);
      await this.unsetWarning().catch((e: unknown) => this.error(e));
      await this.setUnavailable(this.homey.__('error.unreachable')).catch((e: unknown) => this.error(e));
    });
  }

  /**
   * Put this device's identity where a person can read it, on the device's own settings page.
   *
   * Serial numbers are what every eufy support thread, wire capture and bug report is keyed on, and
   * Homey shows a device's own id rather than the vendor's. The station serial answers the question
   * behind most of the odd behaviour here — which HomeBase a camera is attached to, and therefore
   * whether it can serve RTSP at all. The model row names the product beside them — the SDK's
   * `modelName`, with the record's T-code when it states one that differs — so a report carries what
   * the unit is without decoding its serial prefix.
   *
   * The account answers the other half. This app holds ONE cloud session for the whole install
   * (`app.ts`), so every device here came from whichever account is signed in — and when that is not
   * the one someone expected, the symptom is a device that vanished, appeared twice, or will not
   * respond, none of which says "wrong account" on its face. It is a LABEL row: the sign-in lives in
   * the pair and repair flows, and a second place to edit it would be a second source of truth for
   * the one credential the whole app runs on.
   *
   * The password is never read, let alone written here — `session.account()` exists so this path
   * cannot reach one. The country rides along because it is not cosmetic: eufy serves an account from
   * a regional server, so it is half of what identifies the session.
   *
   * Written only when it changes: `connect()` runs on every re-login and every reconnect, and a
   * settings write per pass is churn for a value that moves once in a device's life. A row a driver
   * does not declare is skipped rather than written blind — `setSettings` on an undeclared key is an
   * error, and the settings schema is per driver.
   */
  private async publishIdentity(): Promise<void> {
    const stationSn = (this.dev as (EufyDevice & { stationSn?: string }) | undefined)?.stationSn;
    const model = this.dev && (this.dev.model && this.dev.model !== this.dev.modelName
      ? `${this.dev.modelName} (${this.dev.model})`
      : this.dev.modelName);
    const account = this.eufyApp.session?.account();
    const wanted: Record<string, string> = {
      deviceSn: this.sn,
      ...(model ? { deviceModel: model } : {}),
      stationSn: stationSn ?? this.sn,
      // Signed out leaves the row alone: the last known account is a better answer than a blank one,
      // and `connect()` has already returned before this on that path anyway.
      ...(account ? { linkedAccount: `${account.email} (${account.country})` } : {}),
    };
    const present = this.getSettings() as Record<string, unknown>;
    const changed = Object.fromEntries(
      Object.entries(wanted).filter(([key, value]) => key in present && present[key] !== value),
    );
    if (!Object.keys(changed).length) return;
    await this.setSettings(changed).catch((err: unknown) =>
      this.error('could not record this device\'s identity in its settings', err),
    );
  }

  /** The SDK client this device's object was resolved against — see {@link connected}. */
  private connectedTo?: EufyMega;

  /** When {@link refresh} may next retry a failed bring-up, and the wait it last used; both 0 once one succeeds. */
  private retryAt = 0;
  private retryMs = 0;

  /** A bring-up in flight, so a second caller joins it rather than assembling the device twice. */
  private connecting?: Promise<void>;

  /**
   * Whether this device is already resolved against the client the app holds NOW.
   *
   * The test a second bring-up is skipped on. A re-login builds a new client, so it answers false
   * there and the device is rebuilt as it always was; signed out it answers false too, because a
   * device cannot be current against a client that is gone.
   */
  protected get connected(): boolean {
    const eufy = this.eufyApp.client;
    return eufy !== undefined && this.dev !== undefined && this.connectedTo === eufy;
  }

  /**
   * Resolve the SDK device, reconcile capabilities and seed values.
   *
   * Kept separate from `onInit` because it also runs after a re-login, when the SDK object the app
   * held has been replaced.
   *
   * ONE AT A TIME, and skipped where there is nothing to do. A sign-in is arrived at from two
   * directions — this device's own `onInit`, held at the app's ready gate since start-up, and
   * `reconnectDevices` walking every device once the login lands — and both used to run the whole
   * bring-up. Joining an in-flight run, and returning outright when the device is already current,
   * is what makes it happen once however many callers ask.
   */
  async connect(): Promise<void> {
    if (this.connecting) {
      await this.connecting;
      // Unless the client moved on under that run: a re-login replaces it, and a device left
      // pointing at the closed session is exactly what `reconnectDevices` is called to fix.
      if (this.connected) return;
    } else if (this.connected) {
      return;
    }
    this.connecting = this.bringUp().finally(() => {
      this.connecting = undefined;
    });
    await this.connecting;
  }

  /** The bring-up itself. Never called directly — {@link connect} owns when it runs and how often. */
  private async bringUp(): Promise<void> {
    // Re-entering the gate. `connect` also runs on a re-login and on every `reconnectDevices`, where
    // the capability set is rebuilt against a freshly bound SDK device and moves just as much as it
    // does on a cold start.
    this.preparing = true;
    // WAIT for the sign-in rather than giving up on it. Homey initialises every device while the
    // app's login is still in flight, and reading the client here found nothing — so this returned
    // having done nothing at all, and the capability set was installed later by `reconnectDevices`.
    // That is what made the bring-up anyone could watch the second one. See `EufyApp.whenReady`.
    const eufy = await this.eufyApp.whenReady();
    if (!eufy) {
      // Gate down on the way out. Neither of these two exits leaves a half-built surface to protect,
      // and holding the gate up would strand the device: `refresh` would refuse it for the life of the
      // process, where before it kept working against whatever was already bound.
      this.preparing = false;
      await this.unsetWarning().catch((err: unknown) => this.error(err));
      await this.setUnavailable(this.homey.__('error.not_signed_in')).catch((err: unknown) => this.error(err));
      return;
    }

    try {
      this.dev = await eufy.getDevice(this.sn);
    } catch (err) {
      this.preparing = false;
      this.error('could not resolve device', err);
      await this.unsetWarning().catch((err: unknown) => this.error(err));
      await this.setUnavailable(this.homey.__('error.unreachable')).catch((err: unknown) => this.error(err));
      return;
    }

    try {
      this.guardMode = offersGuardMode(
        this.sn,
        this.dev.codec,
        ownsItsSession(eufy, this.sn),
        await this.eufyApp.accountDevices(),
      );
      await this.adoptPreferences();
      await this.publishIdentity();
      await this.reconcileCapabilities();
      // Everything a person can see is decided before the device is offered to them: the capability set
      // is given time to stop moving, the detections are reset, and every bound value is published.
      // `setAvailable` is the last line for that reason.
      await this.settleCapabilities();
      // After reconcile, so a capability added on this pass is included; before refresh, so nothing
      // reads a detection this app is about to admit it cannot vouch for.
      await this.resetDetections();
      await this.pull();
      // Noted only once the bring-up has actually finished, so `connected` means a device that is UP
      // against this client rather than one that got as far as resolving against it. A run that threw
      // half-way leaves this alone and is retried by the next caller, which is what a device stuck
      // permanently half-built would otherwise cost.
      this.connectedTo = eufy;
      this.retryAt = this.retryMs = 0;
    } finally {
      // The gate comes down here and not a line earlier: `setAvailable` is the announcement that the
      // surface is finished, so everything that could still change it has to have run first. In a
      // `finally`, because a step that throws must not leave `refresh` refused for the life of the process.
      this.preparing = false;
    }
    // Clears the "setting up" warning `onInit` raised.
    await this.unsetWarning().catch((err: unknown) => this.error(err));
    await this.setAvailable().catch((err: unknown) => this.error(err));
  }

  /**
   * Hold on until this device's capability set stops changing.
   *
   * The set is reconciled from evidence the device has ALREADY reported, so one that is still
   * reporting grows between passes — and the growth is what the user would otherwise watch. Rather
   * than guess a fixed delay, this reconciles on a quiet interval and returns once the set has held
   * still for a budget, restarting that budget on every pass that changes something. So a device
   * complete on arrival leaves quickly, and one filling in is held for as long as it keeps filling.
   *
   * Bounded by {@link SETTLE_CEILING_MS} either way, and a timeout is not a failure: whatever has not
   * arrived by then is picked up by `syncCapabilities` on the next refresh, exactly as it was before.
   *
   * The reconcile it calls is single-flighted, so a pass that arrives while one is still installing
   * joins it rather than starting another — which is what keeps this loop from competing with the
   * event and refresh traffic that lands on the same device while it is coming up.
   */
  private async settleCapabilities(): Promise<void> {
    const ceiling = Date.now() + SETTLE_CEILING_MS;
    let previous = this.getCapabilities().join();
    let quietUntil = Date.now() + SETTLE_QUIET_BUDGET_MS;
    while (Date.now() < ceiling) {
      await new Promise((resolve) => this.homey.setTimeout(resolve, SETTLE_QUIET_MS));
      await this.reconcileCapabilities();
      const current = this.getCapabilities().join();
      if (current !== previous) {
        // Still arriving, so the clock restarts. This is the line the single deadline was missing: a
        // device under load installs its set across many passes, and each one is evidence that it has
        // not finished rather than time already spent.
        previous = current;
        quietUntil = Date.now() + SETTLE_QUIET_BUDGET_MS;
        continue;
      }
      // An EMPTY set never settles, which is the case worth spending the ceiling on: a robot vacuum's
      // data points arrive only over secure MQTT, so it resolves with no reads at all and every quiet
      // pass agrees with the last. Leaving early there gives the user a blank tile.
      if (current !== '' && Date.now() >= quietUntil) return;
    }
    this.log('capabilities had not settled within the wait; the refresh loop will pick up the rest');
  }

  /**
   * The reconcile, held to one run at a time. See {@link reconcileCapabilities} and lib/single-flight.ts.
   */
  private readonly reconciler = new SingleFlight(() => this.applyCapabilities());

  /** Every capability a pass of the window asked for — what {@link unseenInstalled} measures against. */
  private seenCapabilities = new Set<string>();

  /** When the window was last written to the store, and how many seen ids it held then. */
  private storedWindow?: { at: number; seen: number };

  /** The capabilities a device class installs itself, which no pass describes and none may take off as undescribed. */
  protected readonly ownCapabilities: readonly string[] = [];

  /** The unmatched option lists last logged, so a pass that finds the same ones stays quiet. */
  private reportedUnmatched = '';

  /**
   * When the window's first describing pass landed, moved back by the time earlier runs spent in it; the start
   * of the {@link UNSEEN_AFTER_MS} window.
   */
  private boundSince?: number;

  /**
   * Bring Homey's capability list in line with what this unit actually exposes.
   *
   * ONE AT A TIME, and this is the whole reason the method is split in two. `addCapability` is a
   * round trip per id and every one is awaited, so a device installing ten of them is busy for
   * seconds — and during those seconds `refresh()` keeps arriving (an event, the app's loop, a Flow
   * action), each pass asking `syncCapabilities` for a diff that is taken against
   * `getCapabilities()`, which cannot see an add that has not landed yet. Every pass therefore finds
   * the same ten missing and starts a reconcile of its own. On real hardware a doorbell coming up
   * logged "capability set changed" nine times in a fifth of a second and added
   * `eufy_doorbell_videoquality` eleven times.
   *
   * So a caller that arrives during a run JOINS it rather than starting another, and lib/single-flight.ts
   * runs one more pass at the end for the caller whose reason for asking — a widening the SDK just
   * reported — arrived after this pass had already read the manifest.
   */
  async reconcileCapabilities(): Promise<void> {
    await this.reconciler.run();
  }

  /**
   * Install the difference between what Homey has and what this unit exposes.
   *
   * Only ADDS are applied, and only the missing ones: `addCapability` is expensive and a no-op init is
   * the common case. The manifest is what the device has reported so far, and on a cold start that is a
   * fraction of it — so a capability the manifest does not mention yet is one still to arrive, not one
   * the device lost. See {@link capabilityDiff}. Six removals are explicit rather than diffed: a
   * picker variant replaced by another ({@link supersededVariants}), a property this app withholds
   * ({@link withheldInstalled}), a control this Homey cannot serve ({@link hostRefusedInstalled}), a
   * guard mode the unit does not offer ({@link guardModeRefusedInstalled}), a capability the SDK refuses
   * for this model ({@link modelRefusedInstalled}), and a write-only row a read now carries
   * ({@link shadowedInstalled}). One is generic: a row no pass of this run has described once the run
   * is {@link UNSEEN_AFTER_MS} old ({@link unseenInstalled}).
   *
   * Never called directly — {@link reconcileCapabilities} owns when this runs and how often.
   */
  private async applyCapabilities(): Promise<void> {
    if (!this.dev) return;
    const manifest = this.dev.describe();

    // A manifest that describes NOTHING is not evidence that the device lost everything.
    //
    // `describe()` reads the capability objects the SDK has BOUND, and a device can be between
    // bindings: the client was just rebuilt by a re-login, or `rebindReads` is replacing the action
    // map after a report widened the evidence. The capabilities themselves are safe — nothing is ever
    // removed by a reconcile (see `capabilityDiff`) — but taken at face value an empty `details` would
    // replace the bindings with nothing, leaving every installed control with no reading behind it.
    // So the bindings are left alone until the device describes itself again.
    //
    // A device that genuinely has nothing is unaffected: it has nothing to keep.
    if (!manifest.details.length && this.getCapabilities().length) {
      this.log('the SDK described no capabilities on this pass; keeping the ones already installed');
      this.registerWriteListeners();
      return;
    }

    const decodesStills = !isCloud(this.homey);
    const { capabilities, bindings, skipped, unmatched } = capabilitiesFor(manifest, this.tile, this.deviceDomains(), ownsItsSession(this.eufyApp.client, this.sn), decodesStills, this.guardMode);
    this.bindings = bindings;
    this.markUnreflected(manifest);

    if (this.boundSince === undefined) {
      const resumed = resumeUnseenWindow(this.getStoreValue(UNSEEN_WINDOW_STORE), Date.now());
      this.seenCapabilities = resumed.seen;
      this.boundSince = resumed.boundSince;
      // One more pass once the window has passed, so the sweep does not wait for the next refresh.
      this.homey.setTimeout(() => {
        this.reconcileCapabilities().catch((err: unknown) => this.error('reconcile after the unseen window', err));
      }, Math.max(0, this.boundSince + UNSEEN_AFTER_MS - Date.now()));
    }
    for (const id of capabilities) this.seenCapabilities.add(id);
    this.storeUnseenWindow();

    if (skipped.length) this.log('unrenderable properties skipped:', skipped.join(', '));
    const reported = unmatched.join('; ');
    if (reported && reported !== this.reportedUnmatched) this.log('options no catalog list matches:', reported);
    this.reportedUnmatched = reported;

    const { add } = capabilityDiff(this.getCapabilities(), capabilities);
    for (const id of add) {
      this.log('adding capability', id);
      await this.addCapability(id).catch((err: unknown) => this.error(`addCapability ${id}`, err));
    }

    await this.titleBatteryTemperature();

    // A picker whose option set changed moves to another variant's id, so the one it replaces goes —
    // after the add, so the tile is never without one. See `supersededVariants`.
    const superseded = supersededVariants(this.getCapabilities(), capabilities);
    for (const id of superseded) {
      this.log('replacing capability', id, '(this device offers a different set of values)');
      await this.removeCapability(id).catch((err: unknown) => this.error(`removeCapability ${id}`, err));
    }

    // What the device ended up with, once per pass that changed something. The capability set is
    // derived from evidence that arrives over time, so "which controls does this unit have, and when
    // did it get them" is the first question behind every report of a missing row — and answering it
    // from a log beats asking someone to describe a tile.
    const withheld = withheldInstalled(this.getCapabilities(), capabilities);
    for (const id of withheld) {
      this.log('removing capability', id, '(no longer shown on this tile)');
      await this.removeCapability(id).catch((err: unknown) => this.error(`removeCapability ${id}`, err));
    }

    const refused = hostRefusedInstalled(this.getCapabilities(), decodesStills);
    for (const id of refused) {
      this.log('removing capability', id, '(this Homey cannot serve it)');
      await this.removeCapability(id).catch((err: unknown) => this.error(`removeCapability ${id}`, err));
    }

    const unguarded = guardModeRefusedInstalled(this.getCapabilities(), this.guardMode);
    for (const id of unguarded) {
      this.log('removing capability', id, '(this unit arms nothing of its own)');
      await this.removeCapability(id).catch((err: unknown) => this.error(`removeCapability ${id}`, err));
    }

    const refusedByModel = modelRefusedInstalled(this.getCapabilities(), manifest);
    for (const id of refusedByModel) {
      this.log('removing capability', id, '(this model does not have it)');
      await this.removeCapability(id).catch((err: unknown) => this.error(`removeCapability ${id}`, err));
    }

    const shadowed = shadowedInstalled(this.getCapabilities(), bindings);
    for (const id of shadowed) {
      this.log('removing capability', id, '(the same control is already on this device)');
      await this.removeCapability(id).catch((err: unknown) => this.error(`removeCapability ${id}`, err));
    }

    const uncatalogued = catalogRefusedInstalled(this.getCapabilities(), capabilities, manifest.model);
    for (const id of uncatalogued) {
      this.log('removing capability', id, "(this product's description has no such setting)");
      await this.removeCapability(id).catch((err: unknown) => this.error(`removeCapability ${id}`, err));
    }

    const unseen = unseenInstalled(
      this.getCapabilities().filter((id) => !this.ownCapabilities.includes(id)),
      this.seenCapabilities,
      this.boundSince,
      Date.now(),
      describedByReportsAlone(this.eufyApp.client, this.sn),
    );
    for (const id of unseen) {
      this.log('removing capability', id, `(not described by the SDK in ${UNSEEN_AFTER_MS / 60_000} minutes of this run)`);
      await this.removeCapability(id).catch((err: unknown) => this.error(`removeCapability ${id}`, err));
    }

    if (add.length || superseded.length || withheld.length || refused.length || unguarded.length || refusedByModel.length || shadowed.length || uncatalogued.length || unseen.length) {
      this.log('capabilities now:', this.getCapabilities().join(', '));
    }

    this.registerWriteListeners();
    this.registerColorListener();
  }

  /**
   * Title `measure_temperature` as the battery's, once: `setCapabilityOptions` is expensive, and a row
   * added at runtime takes its title from nowhere else. A failure costs the title, not the reconcile.
   */
  private async titleBatteryTemperature(): Promise<void> {
    const id = 'measure_temperature';
    if (!this.getCapabilities().includes(id)) return;
    const options = this.capabilityOptions(id);
    if (options.title) return;
    await this.setCapabilityOptions(id, { ...options, title: BATTERY_TEMPERATURE_TITLE }).catch((err: unknown) =>
      this.error(`could not title ${id}`, err),
    );
  }

  /**
   * Write the {@link UNSEEN_AFTER_MS} window to the store, so a restart continues it: when a pass saw an id the
   * stored window has not, or a minute after the last write; cleared once the window has passed.
   */
  private storeUnseenWindow(): void {
    if (this.boundSince === undefined) return;
    const now = Date.now();
    const window = unseenWindowToStore(this.seenCapabilities, this.boundSince, now);
    const last = this.storedWindow;
    if (!window) {
      if (last?.seen === -1) return;
      this.storedWindow = { at: now, seen: -1 };
      void this.unsetStoreValue(UNSEEN_WINDOW_STORE).catch((err: unknown) => this.log('could not clear the unseen window', err));
      return;
    }
    if (last && last.seen === window.seen.length && now - last.at < 60_000) return;
    this.storedWindow = { at: now, seen: window.seen.length };
    void this.setStoreValue(UNSEEN_WINDOW_STORE, window).catch((err: unknown) => this.log('could not store the unseen window', err));
  }

  /**
   * Whether a write to this capability actually reaches the device.
   *
   * The question a dashboard widget has to ask before it greys a control out, and the answer is NOT
   * `bindings.get(id)?.writable` on its own. `bindings` is replaced wholesale on every reconcile,
   * while a capability listener is registered once and stays — so a pass that described this device
   * thinly leaves the tile's picker working off the listener it already has, and anything reading the
   * current bindings would call the same control dead. Both sources together are what "a press
   * reaches the device" means, which is what keeps the widget and the tile saying the same thing.
   */
  canWrite(id: string): boolean {
    if (!this.hasCapability(id)) return false;
    return (
      Boolean(this.bindings.get(id)?.writable) ||
      Boolean(this.writeListeners?.has(id)) ||
      id === GUARD_MODE_ID ||
      Boolean(this.dev && COMMAND_CAPABILITIES.has(id) && commandBindingFor(this.dev.describe(), id))
    );
  }

  /**
   * Whether this device has described itself to the app since the process started.
   *
   * `bindings` is empty from `onInit` until a reconcile installs one, and a device whose state lives
   * only on its realtime wire — a robot vacuum — describes NOTHING for as long as it stays quiet.
   * {@link applyCapabilities} deliberately keeps the capabilities Homey already holds in that window
   * rather than stripping the tile bare, which means the tile can look complete while nothing behind
   * it is wired yet: the picker moves and no listener hears it.
   *
   * So this is not the same question as {@link canWrite}, and a surface reporting why a write cannot
   * land needs both — "it has not spoken yet" and "it spoke, and has no verb for this" are different
   * answers, and only the first one comes back by itself.
   */
  get described(): boolean {
    return this.bindings.size > 0;
  }

  /**
   * Register a listener for every writable capability.
   *
   * `binding.writable` already reflects the SDK's own gating — a write the device gave no evidence
   * for, or one whose wire is unverified, is not installed and never reaches here. That is what keeps
   * a control that silently does nothing off the user's screen.
   *
   * Two kinds of write reach this. Most are a PROPERTY the device stores. A few are a COMMAND: the
   * value is a state the device reports rather than one it holds, and the way to reach it is to tell
   * the device to do something. A robot's `vacuumcleaner_state` is the second kind — which is what
   * makes the tile's picker and Homey's own *Start cleaning* / *Return to dock* / *Stop* Flow cards
   * work, since those set the capability and land here.
   *
   * A command capability is listened to as soon as it is INSTALLED, binding or not. Homey keeps the
   * capabilities from the last run, and a robot whose state lives only on its realtime wire describes
   * nothing until it next reports — so without this the tile's picker and those Flow cards met no
   * listener at all and Homey answered "Missing Capability Listener". See {@link writeInstalled}.
   * Every other installed setable capability is listened to the same way, for the same reason: see
   * `awaitedWrites` in lib/capability-map.
   */
  registerWriteListeners(): void {
    for (const [id, binding] of this.bindings) {
      if (!binding.writable) continue;
      // Colour capabilities (`light_hue`/`light_saturation`) are not property writes: they are set
      // together via `setColor`, wired once by `registerColorListener`, not one at a time here.
      if (binding.color) continue;
      this.writeListeners ??= new Map();
      this.writeListeners.set(id, binding);
      this.listen(id);
    }
    for (const id of COMMAND_CAPABILITIES) {
      if (this.hasCapability(id)) this.listen(id);
    }
    if (this.hasCapability(GUARD_MODE_ID)) this.listen(GUARD_MODE_ID);
    for (const id of awaitedWrites(this.getCapabilities(), this.homey.manifest?.capabilities)) this.listen(id);
  }

  /** Register the one capability listener for `id`, once: Homey keeps a single listener per capability. */
  private listen(id: string): void {
    if (this.listening?.has(id)) return;
    this.listening ??= new Set();
    this.listening.add(id);
    this.registerCapabilityListener(id, async (value: unknown) => {
      if (id === 'onoff' && value === false && this.getSetting(ALWAYS_ON_SETTING) === true) {
        throw new Error(this.homey.__('error.always_on'));
      }
      return this.writeInstalled(id, value);
    });
  }

  /**
   * A capability listener's write: through the last writable binding for `id`, or — for a command
   * capability with none yet — through the verbs the device installed, which need no read behind them.
   *
   * Refuses with the reason when neither exists: the device described the value and installed no write
   * for it, is not resolved, has not described itself since the app started, or installed no verb for
   * this.
   *
   * The first of those is a standing fact about the unit rather than a moment in its start-up, and it
   * is told apart because Homey cannot be: a capability's control is drawn from its definition, which
   * is one per id for every device, so a value this unit only reports still gets the toggle. A camera
   * behind a station whose control channel does not carry a setting is the common case, and "does not
   * support that action" reads there as a fault in a device that is working as it can.
   */
  private async writeInstalled(id: string, value: unknown): Promise<void> {
    if (id === GUARD_MODE_ID) return this.writeHouseMode(id, value);
    const binding = this.writeListeners?.get(id) ?? (this.dev && commandBindingFor(this.dev.describe(), id));
    if (binding) return this.writeBound(id, binding, value);
    if (this.bindings.has(id)) {
      this.log(`write ${id} = ${String(value)}: this device reports that value and takes no write for it`);
      throw new Error(this.homey.__('error.read_only'));
    }
    this.log(`write ${id} = ${String(value)}: nothing on this device carries that write yet`);
    if (!this.dev) throw new Error(this.homey.__('error.unreachable'));
    throw new Error(this.homey.__(this.described ? 'error.action_unavailable' : 'error.not_ready'));
  }

  /**
   * Send one value to the device, through whichever route this binding's write takes.
   *
   * Extracted from the capability listener because it has a SECOND caller: a value whose setter accepts
   * fewer values than its read reports has no capability listener at all — the capability is read-only,
   * since its picker lists everything the value can hold — and its Flow card writes through here
   * instead. See {@link setValue} and `Binding.setValues`.
   *
   * Being the one write path is also why a per-unit domain is checked here (`DEVICE_DOMAINS` in
   * lib/capability-map): every route to the device passes through, so a level this robot does not offer
   * is refused whether it came from the tile's picker — which still carries what the robot can REPORT —
   * or from a Flow built when the robot named a different set. A device that named none accepts the
   * whole scale.
   *
   * A property write that lands is held against older reports for as long as a read can trail it, so
   * the refresh after it cannot flip the control back. See {@link WriteHold}.
   */
  private async writeBound(id: string, binding: Binding, value: unknown): Promise<void> {
    const field = deviceDomainFor(binding.capability, binding.property);
    if (field && !accepts(this.boundField(binding.capability, field), value)) {
      this.log(`write ${id} = ${String(value)}: this device does not offer that value`);
      throw new Error(this.homey.__('error.action_unavailable'));
    }
    if (binding.command) return this.command(id, binding, value);
    if (binding.lookup) return this.select(id, binding, value);

    const outgoing = binding.write ? binding.write(value as never) : value;
    // A write-only member has no name in the flat property namespace for `setProperty` to
    // resolve, so its own setter is the only way in.
    if (binding.setter) {
      const { method, arg } = binding.setter;
      return this.held(id, value, () => this.runAction(binding.capability, method, { [arg]: outgoing }));
    }

    this.log(`write ${id} → ${binding.capability}.${binding.property} =`, outgoing, this.readEvidence(id, binding));
    const eufy = this.eufyApp.client;
    if (!eufy) throw new Error(this.homey.__('error.not_signed_in'));
    await this.held(id, value, () =>
      this.guardOp(`set:${binding.capability}.${binding.property}`, () =>
        this.bounded(
          eufy.setProperty(this.sn, binding.property, outgoing as boolean | number | string),
          `set ${binding.property}`,
        ),
      ),
    );
  }

  /**
   * What stands behind a capability's read, for a diagnostics log: the model, the wire param the value
   * was last reported on (none when the SDK is answering a default), and whether the read is one the
   * SDK says does not follow its own write.
   */
  private readEvidence(id: string, binding: Binding): string {
    const read = this.dev?.getProperty(binding.property);
    const from = read ? `param ${read.paramType} = ${JSON.stringify(read.value)}` : 'no param reported';
    return `(${this.dev?.model ?? 'unknown model'}; read: ${from}${this.untrustedRead(id) ? ', untrusted' : ''})`;
  }

  /**
   * Run one write with `value` held on `id` from before it is sent, so a refresh that lands while it
   * is in flight — or the one an action runs after it — cannot publish the value it replaces. A write
   * that fails releases the hold: nothing changed, so the device's own report stands.
   */
  private async held(id: string, value: unknown, write: () => Promise<void>): Promise<void> {
    this.writeHold.hold(id, value, this.eufyApp.readLagMs);
    try {
      await write();
    } catch (err) {
      this.writeHold.release(id);
      throw err;
    }
  }

  /**
   * Set the guard mode by setting the mode of the house this station is in, as eufy's app does: the SDK
   * writes the house's cloud config, then every station of the house that is online and not already in
   * the mode (`setHouseMode`). So one write moves every station of the house, and the others follow on
   * their own reports.
   *
   * The mode is written to this station alone, as its own property, wherever the house write does not
   * reach it: a mode a house cannot be set to (see {@link houseModeOf}: schedule, the custom ones, off,
   * geofence), a station the device list places in no house, a house write eufy's cloud refuses (a
   * shared account gets `update_home_config failed`), and a house whose write left this station out.
   * Fails with the station's own reason when the house write reached it and it refused; a station
   * skipped (offline, or already in the mode) is not a failure.
   *
   * A camera always writes itself alone: a Flow that has cameras follow the HomeBase's mode would
   * otherwise write the HomeBase back, and two modes set shortly after each other keep undoing each other.
   */
  private async writeHouseMode(id: string, value: unknown): Promise<void> {
    const mode = houseModeOf(value);
    const eufy = this.eufyApp.client;
    if (!eufy) throw new Error(this.homey.__('error.not_signed_in'));
    const alone = (why: string): Promise<void> => {
      this.log(`write ${id} = ${String(value)}: ${why}, written to this station alone`);
      return this.guardOp(`set:${HOUSE_MODE_KEY}`, () =>
        this.bounded(eufy.setProperty(this.sn, 'armingMode', Number(value)), 'set armingMode'),
      );
    };
    await this.held(id, value, async () => {
      if (!mode) return alone('not a house mode');
      if (this.tile === 'camera') return alone('a camera sets its own mode');
      const houseId = (await eufy.getDevices()).find((d) => d.sn === this.sn)?.houseId;
      if (houseId === undefined) return alone('the device list places this station in no house');
      this.log(`write ${id} → house mode ${mode}`);
      let results;
      try {
        results = await this.guardOp(`house:${houseId}`, () =>
          this.bounded(eufy.setHouseMode(houseId, mode), 'set house mode'),
        );
      } catch (err) {
        return alone(`house mode ${mode} failed (${(err as Error).message})`);
      }
      this.log(`house mode ${mode}:`, results.map((r) => `${r.name ?? r.sn.slice(0, 5)} ${r.result}`).join(', ') || 'no station written');
      const mine = results.find((r) => r.sn === this.sn);
      if (!mine) return alone('the house write left this station out');
      if (mine.result === 'failed') throw mine.error instanceof Error ? mine.error : new Error(String(mine.error));
    });
    // The SDK lands an answered mode itself, so no report trails this write. A skipped one is never
    // confirmed, and holding it would hide a mode set at the keypad.
    this.writeHold.release(id);
  }

  /** Writes from Homey the device's reports have not caught up with yet. See lib/write-hold.ts. */
  private readonly writeHold = new WriteHold();

  /**
   * Carry a choice made while a preference was a capability into its setting, then take it off.
   *
   * Live video and the detection latch spent two releases on the tile and are driver settings again
   * — see lib/preferences.ts for the argument. Somebody who chose the relay, or a latch of their own,
   * in that window must not be silently put back on the shipped default. The relay especially: it is
   * the one live path whose bytes cross this process, so reverting it changes what the app costs a
   * Homey Pro without saying so.
   *
   * FIRST in `connect()`, before the reconcile and well before `EufyCameraDevice.setupVideo` reads
   * the choice, so the very first pass after the update already acts on what the person asked for.
   * Idempotent by construction: the capability is gone afterwards, so the next connect finds nothing.
   *
   * The capability's value wins over the setting, which on a migrating device is the shipped default
   * nobody touched. A device that never carried the capability — paired before it, or after it went —
   * is untouched, as is a driver that declares no such row (`setSettings` on an undeclared key is an
   * error, and the settings schema is per driver).
   */
  private async adoptPreferences(): Promise<void> {
    const present = this.getSettings() as Record<string, unknown>;
    for (const [setting, capability] of Object.entries(RETIRED_PREFERENCES)) {
      if (!this.hasCapability(capability)) continue;
      const chosen = this.getCapabilityValue(capability);
      this.log(`adopting ${setting} off the retired ${capability}:`, chosen);
      if (setting in present && chosen !== null && chosen !== undefined) {
        await this.setSettings({ [setting]: chosen }).catch((err: unknown) =>
          this.error(`could not carry ${capability} into settings`, err),
        );
      }
      await this.removeCapability(capability).catch((err: unknown) =>
        this.error(`removeCapability ${capability}`, err),
      );
    }
  }

  /**
   * Wire a light's colour: `light_hue` + `light_saturation`, set together through the SDK's `setColor`.
   *
   * Registered once, and only when both colour capabilities are bound (a colour-capable light). A
   * multiple-capability listener is used because a colour is one act — Homey sets both axes for it —
   * and the SDK takes RGB, not two axes. {@link COLOR_DEBOUNCE_MS} is what gathers them into a single
   * call; an axis that still did not arrive falls back to what the capability holds, which is right
   * for the axis the user did not touch and is all there is for the one they did.
   *
   * Brightness is untouched: `setColor` preserves it, so the colour is sent at full value and `dim`
   * carries the level. There is no colour read-back, so the tile shows the last colour set.
   */
  private colorListener = false;

  registerColorListener(): void {
    if (this.colorListener) return;
    if (!this.bindings.get('light_hue')?.color || !this.bindings.get('light_saturation')?.color) return;
    this.colorListener = true;
    this.registerMultipleCapabilityListener(
      ['light_hue', 'light_saturation'],
      async (values: Record<string, unknown>) => {
        const rgb = colorWrite(
          { hue: values.light_hue, saturation: values.light_saturation },
          { hue: this.getCapabilityValue('light_hue'), saturation: this.getCapabilityValue('light_saturation') },
        );
        this.log(`write colour → smart_light.setColor(${rgb.red}, ${rgb.green}, ${rgb.blue})`);
        await this.callBound('smart_light', 'setColor', [rgb]);
      },
      COLOR_DEBOUNCE_MS,
    );
  }

  /**
   * Call an SDK method on a bound capability with RAW arguments — for a method whose argument is not a
   * flat value `runAction` can position (an object like `setColor`'s RGB). Goes through the same time
   * bound and "ask once" guard as every other device operation. `done` gets the method's answer even when
   * that comes after the time bound.
   */
  private async callBound(capability: string, method: string, args: unknown[], done?: (result: unknown) => Promise<void>): Promise<void> {
    if (!this.dev) throw new Error(this.homey.__('error.unreachable'));
    const detail = this.dev.describe().details.find((d) => d.capability === capability);
    const bound = detail?.accessor ? this.boundCapability(detail.accessor) : undefined;
    const fn = bound?.[method];
    if (typeof fn !== 'function') {
      this.log(`action ${capability}.${method} is not available on this device`);
      throw new Error(this.homey.__('error.action_unavailable'));
    }
    await this.guardOp(`${capability}.${method}`, () =>
      this.bounded((fn as (...a: unknown[]) => Promise<unknown>).apply(bound, args).then(done), `${capability}.${method}`),
    );
    await this.refresh();
  }

  /**
   * Run a card of `ARGUMENT_ACTIONS` in lib/flow.ts. Its arguments are never logged: a passcode can be one.
   *
   * A picker left empty, or holding a row that carries no id, is refused before anything is sent.
   */
  async runArguments(action: OfferedAction, values: Readonly<Record<string, unknown>>): Promise<void> {
    const { capability, method } = action;
    const args = action.call!(values);
    if (args.includes(undefined)) throw new Error(this.homey.__('error.nothing_picked'));
    this.log(`action ${capability}.${method}`);
    if (method === 'setDeviceNotification') {
      args[1] = await this.channelOf(args[1] as string | null);
      if (args[1] === undefined) throw new Error(this.homey.__('error.action_unavailable'));
    }
    if (method === 'preset') return this.gotoPreset(Number(args[0]));
    await this.callBound(capability, method, args, async (result) => {
      const kept = this.addedPasscodes();
      const after = passcodesAfter(kept, method, args, result);
      if (after !== kept) this.listedCache = undefined;
      if (after !== kept) await this.setStoreValue(PASSCODES_STORE, after);
    });
  }

  /**
   * The channel of a device attached to this station, looked up at run time because re-adding a device can
   * move it. `null` is this device itself, on channel 0 where its record states none.
   */
  private async channelOf(sn: string | null): Promise<number | undefined> {
    if (sn === null) return (await this.eufyApp.accountDevices())?.find((d) => d.sn === this.sn)?.channel ?? 0;
    return (await this.attachedDevices()).find((d) => d.sn === sn)?.channel;
  }

  private async attachedDevices() {
    return ((await this.eufyApp.accountDevices()) ?? []).filter(
      (d) => d.stationSn === this.sn && d.sn !== this.sn && d.channel !== undefined,
    );
  }

  /** The devices attached to this station, filtered by what the user has typed. */
  async attachedChoices(query: string): Promise<{ id: string; name: string }[]> {
    const wanted = query.trim().toLowerCase();
    return (await this.attachedDevices())
      .map((d) => ({ id: d.sn, name: d.name || d.sn }))
      .filter((row) => row.name.toLowerCase().includes(wanted));
  }

  /** The passcodes added from Homey — see lib/passcodes.ts. */
  private addedPasscodes(): readonly AddedPasscode[] {
    return (this.getStoreValue(PASSCODES_STORE) as AddedPasscode[] | null) ?? [];
  }

  /** What the lock last listed, held for {@link PICKER_CACHE_MS} so typing in a picker asks it once. */
  private listedCache?: { at: number; rows: Promise<AddedPasscode[] | undefined> };

  /** The codes the lock holds, or `undefined` when it cannot list them or did not answer. */
  private async listPasscodes(): Promise<AddedPasscode[] | undefined> {
    let rows: AddedPasscode[] | undefined;
    await this.callBound('lock', 'listPasscodes', [], async (listed) => void (rows = listedPasscodes(listed))).catch((err: unknown) =>
      this.log('passcodes: the lock listed none', err),
    );
    return rows;
  }

  /**
   * The passcodes the change and remove cards offer, filtered by what the user has typed: the lock's own
   * list, or the ones added from Homey when the lock does not give one.
   */
  async passcodeChoices(query: string): Promise<AddedPasscode[]> {
    if (!this.listedCache || Date.now() - this.listedCache.at >= PICKER_CACHE_MS) this.listedCache = { at: Date.now(), rows: this.listPasscodes() };
    const rows = (await this.listedCache.rows) ?? this.addedPasscodes();
    return rows.filter((row) => row.name.toLowerCase().includes(query.trim().toLowerCase()));
  }

  /** The camera's saved-position sub-API, or `undefined` on a camera without one. */
  private presetApi(): PtzPresetActions | undefined {
    const { bound, fn } = this.boundMember('ptz', 'preset');
    return fn?.call(bound) as PtzPresetActions | undefined;
  }

  private async gotoPreset(id: number): Promise<void> {
    const presets = this.presetApi();
    if (!presets) throw new Error(this.homey.__('error.action_unavailable'));
    await this.guardOp('ptz.preset.goto', () => this.bounded(presets.goto(id), 'ptz.preset.goto'));
  }

  private presetCache?: { at: number; presets: readonly PtzPreset[] };
  private presetsInFlight?: Promise<readonly PtzPreset[] | undefined>;

  /** The saved positions this camera's Flow card offers — asked of the camera and held as {@link quickResponseChoices} does. */
  async presetChoices(query: string): Promise<PresetChoice[]> {
    if (!this.presetCache || Date.now() - this.presetCache.at >= PICKER_CACHE_MS) {
      this.presetsInFlight ??= this.fetchPresets().finally(() => {
        this.presetsInFlight = undefined;
      });
      const presets = await this.presetsInFlight;
      if (presets) this.presetCache = { at: Date.now(), presets };
    }
    return presetChoices(this.presetCache?.presets, query, (n) => this.homey.__('ptz.position', { number: n }));
  }

  private async fetchPresets(): Promise<readonly PtzPreset[] | undefined> {
    try {
      const list = this.presetApi()?.list;
      if (!list) {
        this.log('saved positions: no list query bound');
        return undefined;
      }
      const presets = await this.bounded(list(), 'ptz.preset.list');
      this.log(`saved positions: ${presets.length} slots, ${presets.filter((p) => p.raw.enable !== 0).length} in use`);
      return presets;
    } catch (err) {
      this.log('saved positions could not be read', err);
      return undefined;
    }
  }

  /**
   * Run an SDK method that takes ONE numeric value the SDK does not publish an argument for — so
   * `runAction` cannot position it — passing the card's value straight through.
   *
   * `smart_light.setEffect(lightId)` is the case: its id names an entry in a runtime effect catalog
   * with no static domain, so the SDK offers no argument spec (which keeps it off any auto-generated
   * surface) and the app supplies its own number field. The value is a catalog id, so it is coerced to
   * a number; a device outside the SDK's confirmed effect family rejects with the SDK's own reason,
   * which the Flow surfaces. See lib/flow.ts `EFFECT_ARG`.
   */
  async runRawArg(capability: string, method: string, value: unknown): Promise<void> {
    await this.callBound(capability, method, [Number(value)]);
  }

  /**
   * Clean the rooms a Flow card picked — `vacuum_clean.cleanRooms(mapId, rooms)`.
   *
   * Each picked value is a whole {@link RoomChoice} row, carrying the map its room is on, so the map
   * sent is the one the rooms were picked from. Refused before anything reaches the wire when no room
   * was picked, or when the rooms come from two maps: one room-select clean names one map.
   */
  async cleanRooms(capability: string, method: string, picked: readonly unknown[]): Promise<void> {
    const clean = roomCleanOf(picked);
    if (clean === 'none') throw new Error(this.homey.__('error.no_room'));
    if (clean === 'mixedMaps') throw new Error(this.homey.__('error.rooms_mixed_maps'));
    this.log(`clean rooms ${clean.rooms.map((room) => room.id).join(', ')} of map ${clean.mapId}`);
    await this.callBound(capability, method, [clean.mapId, clean.rooms]);
  }

  /**
   * The room rows this robot's Flow card offers, filtered by what the user has typed: the room list on
   * the map the robot last sent, else the one it sent before the app restarted ({@link ROOMS_STORE}).
   *
   * With no room list in memory the robot is asked for its map ({@link askForMap}), without waiting on
   * the answer. With none remembered either, one row saying how to get them; it carries no room, so a
   * Flow run with it picked is refused as one with no room picked.
   */
  async roomChoices(query: string): Promise<(RoomChoice | { name: string; description: string })[]> {
    const held = this.heldMap ? this.roomRows(this.heldMap) : [];
    if (held.length) return filterRoomChoices(held, query);
    void this.askForMap();
    const remembered = rememberedRoomsOf(this.getStoreValue(ROOMS_STORE)) ?? [];
    if (!this.roomsMissingLogged) {
      this.roomsMissingLogged = true;
      const rooms = this.heldMap?.rooms;
      const why = rooms
        ? `the room list of ${rooms.rooms.length} rooms names no map, and neither the map nor the scenes name one`
        : 'no room list arrived on the map stream since the app started';
      this.log(`[rooms] ${why}; ` + (remembered.length ? `offering the ${remembered.length} last remembered` : 'none remembered either'));
    }
    if (remembered.length) return filterRoomChoices(remembered, query);
    return [{ name: this.homey.__('rooms.none_known'), description: this.homey.__('rooms.open_map') }];
  }

  /** When the map was last asked for — see {@link askForMap}. */
  private mapAskedAt = 0;

  /**
   * Ask a docked robot to push its map — `vacuum_clean.requestMap()` — and answer whether a room list
   * arrived within {@link MAP_WAIT_MS}. A robot whose SDK binding installed no `requestMap` is not asked.
   *
   * Sent at most once per {@link MAP_ASK_INTERVAL_MS}, as the picker calls in per keystroke.
   * The picker does not wait on it: Homey gives an autocomplete a few seconds to answer, less than two
   * writes and the wait take, so it answers from what is held and the map arriving is remembered for
   * the next time it opens.
   */
  private async askForMap(): Promise<boolean> {
    if (Date.now() - this.mapAskedAt < MAP_ASK_INTERVAL_MS) return false;
    this.mapAskedAt = Date.now();
    const { bound, fn } = this.boundMember('vacuum_clean', 'requestMap');
    if (!fn) return false;
    try {
      await this.bounded(Promise.resolve(fn.call(bound)), 'map ask');
    } catch (err) {
      this.log('[rooms] asking for the map failed', err);
      return false;
    }
    this.log('[rooms] asked the robot for its map');
    const deadline = Date.now() + MAP_WAIT_MS;
    while (Date.now() < deadline) {
      await new Promise((resolve) => this.homey.setTimeout(resolve, SCENE_QUERY_POLL_MS));
      if (this.heldMap?.rooms) {
        this.log('[rooms] the robot sent its room list');
        return true;
      }
    }
    this.log(`[rooms] no room list within ${MAP_WAIT_MS / 1000}s of asking`);
    return false;
  }

  /** Whether the empty room picker has been logged in this process — once, as the editor calls per keystroke. */
  private roomsMissingLogged = false;

  /**
   * The room rows on a map: under the map its room list names, else the map the snapshot names, else
   * the one map the robot's scenes name.
   */
  private roomRows(snapshot: VacuumMapSnapshot): RoomChoice[] {
    const scenes =
      (this.readBound('vacuum_clean', 'scenes') as readonly VacuumScene[] | undefined) ??
      (this.getStoreValue(SCENES_STORE) as readonly VacuumScene[] | undefined);
    return roomChoicesOf(snapshot.rooms, snapshot.mapId ?? sceneMapIdOf(scenes));
  }

  /** The room list last written to the store, as JSON, so an unchanged list is not written again. */
  private rememberedRoomsJson?: string;

  /** Keep the robot's room list in the device store when it differs from the one kept. */
  private rememberRooms(snapshot: VacuumMapSnapshot): void {
    const rows = this.roomRows(snapshot);
    if (!rows.length) return;
    const json = JSON.stringify(rows);
    if (json === (this.rememberedRoomsJson ??= JSON.stringify(this.getStoreValue(ROOMS_STORE) ?? null))) return;
    this.rememberedRoomsJson = json;
    void this.setStoreValue(ROOMS_STORE, rows).catch((err: unknown) => this.log('could not remember the rooms', err));
  }

  /**
   * Call a READING member on a bound capability — one that answers from state already received.
   *
   * Not {@link callBound}: that one guards, time-bounds and then refreshes, all of which exist because
   * a write goes to the device. A member marked `answers` sends nothing — it decodes the last report the
   * SDK already holds — so there is nothing to bound and nothing to re-read afterwards. An absent member
   * is an ordinary answer here rather than an error: a robot that has not reported yet has no reading,
   * which is the same "nothing to offer" as a robot with no scenes.
   */
  private readBound(capability: string, member: string): unknown {
    const { bound, fn } = this.boundMember(capability, member);
    if (!fn) return undefined;
    try {
      return fn.call(bound);
    } catch (err) {
      this.log(`read ${capability}.${member} failed`, err);
      return undefined;
    }
  }

  /** A member of a bound capability and the object it is called on, or no `fn` when it is not installed. */
  private boundMember(capability: string, member: string): { bound?: Record<string, unknown>; fn?: () => unknown } {
    if (!this.dev) return {};
    const detail = this.dev.describe().details.find((d) => d.capability === capability);
    const bound = detail?.accessor ? this.boundCapability(detail.accessor) : undefined;
    const fn = bound?.[member];
    return typeof fn === 'function' ? { bound, fn: fn as () => unknown } : { bound };
  }

  /**
   * The cleaning-scene rows this robot's Flow card offers, filtered by what the user has typed.
   *
   * Per DEVICE, unlike the light-effect catalog: a robot reports its own scenes with its own ids, so the
   * list is read off this device rather than off the account. Every call asks the robot for its current
   * list ({@link askForScenes}) and answers that; when the robot does not answer, the last report the SDK
   * holds is used, and when it holds none, the last list the robot reported is answered from the device
   * store ({@link SCENES_STORE}). Which scenes are worth offering and what to call them is `lib/scenes.ts`.
   */
  async sceneChoices(query: string): Promise<SceneChoice[]> {
    const fresh = await this.askForScenes();
    const scenes = fresh?.length ? fresh : (this.readBound('vacuum_clean', 'scenes') as readonly VacuumScene[] | undefined);
    if (scenes?.length) {
      this.rememberScenes(scenes);
      return sceneChoices(scenes, query);
    }
    const remembered = this.getStoreValue(SCENES_STORE) as readonly VacuumScene[] | undefined;
    if (!this.scenesMissingLogged) {
      this.scenesMissingLogged = true;
      this.log(
        `[scenes] no scene list reported since the app started (model ${this.dev?.model ?? 'unknown'}); ` +
          (remembered?.length ? `offering the ${remembered.length} last reported` : 'none remembered either'),
      );
    }
    return sceneChoices(remembered, query);
  }

  /** Whether the missing scene list has been logged in this process — once, as the widget polls. */
  private scenesMissingLogged = false;

  /** The scene list last written to the store, as JSON, so an unchanged list is not written again. */
  private rememberedScenesJson?: string;

  /** The scene list last logged in this process, as JSON, so an unchanged list is logged once. */
  private loggedScenesJson?: string;

  /**
   * Keep the robot's reported scene list in the device store, writing only when it changed, and log
   * each list that differs from the last one logged: per scene its id, type, map and whether it can
   * run — never its name, which the user typed.
   */
  private rememberScenes(scenes: readonly VacuumScene[]): void {
    const json = JSON.stringify(scenes);
    if (json !== this.loggedScenesJson) {
      this.loggedScenesJson = json;
      const usable = scenes.filter((s) => s.valid).length;
      const rows = scenes.map((s) => `${s.id} ${s.type} map ${s.mapId ?? '-'} ${s.valid ? 'ok' : (s.invalidReason ?? 'invalid')}`);
      this.log(`[scenes] robot reports ${scenes.length} scenes, ${usable} usable: ${rows.join('; ')}`);
    }
    if (json === (this.rememberedScenesJson ??= JSON.stringify(this.getStoreValue(SCENES_STORE) ?? null))) return;
    this.rememberedScenesJson = json;
    void this.setStoreValue(SCENES_STORE, JSON.parse(json)).catch((err: unknown) => this.log('could not remember the scene list', err));
  }

  private sceneQueryInFlight?: Promise<readonly VacuumScene[] | undefined>;

  /**
   * Ask the robot for its scene list and answer what it reports, or `undefined` when no report arrives
   * within {@link SCENE_QUERY_WAIT_MS}.
   *
   * A robot publishes DP 180 at boot and when a scene changes, and a later report replaces the list the
   * SDK holds, so the held list says only what the robot said last. A `SceneRequest` with method
   * `DEFAULT` makes it publish its current list; the answer lands in the SDK's held state like any other
   * report. A report received within {@link SCENE_REPORT_FRESH_MS} is answered without asking again.
   *
   * The SDK publishes no verb for this, so the query goes through the client's command sink with a
   * plain `aiot-dp` write. Sent to any robot whose `scenes` member is installed — the SDK installs it
   * only when the device record carries DP 180 — and to no other device. The request reads and changes
   * nothing, so a robot that does not answer it costs one {@link SCENE_QUERY_WAIT_MS} wait. Concurrent
   * asks share one query, because the autocomplete calls in on every keystroke.
   */
  private askForScenes(): Promise<readonly VacuumScene[] | undefined> {
    if (!this.boundMember('vacuum_clean', 'scenes').fn) return Promise.resolve(undefined);
    if (Date.now() - (this.sceneReportAt() ?? 0) < SCENE_REPORT_FRESH_MS) {
      return Promise.resolve(this.readBound('vacuum_clean', 'scenes') as readonly VacuumScene[] | undefined);
    }
    this.sceneQueryInFlight ??= this.querySceneList().finally(() => {
      this.sceneQueryInFlight = undefined;
    });
    return this.sceneQueryInFlight;
  }

  /** When the SDK last received this robot's DP 180 report, whether or not its value changed. */
  private sceneReportAt(): number | undefined {
    if (!this.dev) return undefined;
    return Object.values(this.dev.getProperties()).find((p) => p.paramType === SCENE_DP)?.ts;
  }

  /**
   * Send one `SceneRequest` and wait for a DP 180 report received after it was sent. The robot's answer
   * echoes the request's fresh `seq`, so it is a new report even when the list itself is unchanged.
   */
  private async querySceneList(): Promise<readonly VacuumScene[] | undefined> {
    const client = this.eufyApp.client as unknown as {
      commandSinkFor?: (sn: string) => { dispatch(cmd: { kind: 'aiot-dp'; dp: number; value: string }): Promise<void> };
    };
    if (typeof client.commandSinkFor !== 'function') return undefined;
    const sentAt = Date.now();
    try {
      const sink = client.commandSinkFor.call(client, this.sn);
      await this.bounded(sink.dispatch({ kind: 'aiot-dp', dp: SCENE_DP, value: sceneQuery(++sceneQuerySeq) }), 'scene query');
    } catch (err) {
      this.log('scene query failed', err);
      return undefined;
    }
    const deadline = Date.now() + SCENE_QUERY_WAIT_MS;
    while (Date.now() < deadline) {
      await new Promise((resolve) => this.homey.setTimeout(resolve, SCENE_QUERY_POLL_MS));
      if ((this.sceneReportAt() ?? 0) >= sentAt) return this.readBound('vacuum_clean', 'scenes') as readonly VacuumScene[] | undefined;
    }
    return undefined;
  }

  /** The doorbell's last answered quick-response list and when it came — see {@link quickResponseChoices}. */
  private quickResponseCache?: { at: number; responses: readonly QuickResponse[] };
  private quickResponsesInFlight?: Promise<readonly QuickResponse[] | undefined>;

  /**
   * The quick-response rows this doorbell's Flow card offers, filtered by what the user has typed.
   *
   * Unlike {@link sceneChoices} this is FETCHED: `doorbell().quickResponses()` is a P2P request the
   * doorbell answers, and a battery doorbell wakes to do it. Homey asks on every keystroke, so one
   * answer is held for {@link PICKER_CACHE_MS} and a fetch in flight is shared. A failed or
   * timed-out fetch falls back to the last good list, or to nothing, rather than failing the listener.
   * The member is absent on a doorbell bound without a P2P query, which offers nothing.
   */
  async quickResponseChoices(query: string): Promise<QuickResponseChoice[]> {
    const fresh = this.quickResponseCache && Date.now() - this.quickResponseCache.at < PICKER_CACHE_MS;
    if (!fresh) {
      this.quickResponsesInFlight ??= this.fetchQuickResponses().finally(() => {
        this.quickResponsesInFlight = undefined;
      });
      const responses = await this.quickResponsesInFlight;
      if (responses) this.quickResponseCache = { at: Date.now(), responses };
    }
    return quickResponseChoices(this.quickResponseCache?.responses, query);
  }

  /**
   * One bounded fetch of the doorbell's quick-response list, or `undefined` where it cannot answer.
   *
   * Every outcome is logged with its elapsed time — no list query bound, a list (its size and how many
   * are the user's own recordings), or the failure — so a diagnostic report tells an empty answer, a
   * slow wake and an unbound query apart. Counts only: response names can be the user's own words.
   */
  private async fetchQuickResponses(): Promise<readonly QuickResponse[] | undefined> {
    if (!this.dev) return undefined;
    const detail = this.dev.describe().details.find((d) => d.capability === 'doorbell');
    const bound = detail?.accessor ? this.boundCapability(detail.accessor) : undefined;
    const fn = bound?.quickResponses;
    if (typeof fn !== 'function') {
      this.log(`quick responses: no list query bound (doorbell capability ${detail ? 'present' : 'absent'})`);
      return undefined;
    }
    const started = Date.now();
    this.log('quick responses: asking the doorbell');
    try {
      const responses = await this.bounded((fn as () => Promise<QuickResponse[]>).call(bound), 'doorbell.quickResponses');
      const custom = responses.filter((r) => r.custom).length;
      this.log(`quick responses: ${responses.length} answered (${custom} custom) in ${Date.now() - started}ms`);
      return responses;
    } catch (err) {
      this.log(`quick responses could not be read after ${Date.now() - started}ms`, err);
      return undefined;
    }
  }

  /**
   * A member of a bound capability as it stands now — a fact the SDK states about this unit, or a
   * reading its getter answers.
   *
   * `suction().supportedLevels` is the fact this was written for: the levels the model's own data-point
   * catalog names, which is not a device param and so has no entry in the property namespace and no
   * getter to call. A reading such as `vacuumClean().mopLevel` answers through its evidence-gated getter.
   * Absent where the capability is not installed, the SDK named nothing, or the device has not reported
   * it — which every caller reads as "no opinion" rather than "nothing is supported".
   */
  boundField(capability: string, field: string): unknown {
    if (!this.dev) return undefined;
    const detail = this.dev.describe().details.find((d) => d.capability === capability);
    const bound = detail?.accessor ? this.boundCapability(detail.accessor) : undefined;
    return bound?.[field];
  }

  /**
   * The options this device offers for a value card whose accepted set is a per-unit fact.
   *
   * What fills the suction card's autocomplete. A dropdown could not do this: its options live in the
   * manifest and are the same for every robot in the tile, so an X10 Omni was offered BoostIQ and
   * MaxPro — two of the six levels the scale names and neither of them on its own menu. The list is
   * read off this device, so each robot is offered its own; one whose catalog names no range is offered
   * the whole scale, exactly as the dropdown showed.
   */
  async valueChoices(card: ValueCard, query: string): Promise<ValueChoice[]> {
    const domain = card.setValues ?? card.values ?? [];
    const supported = card.deviceValues ? this.boundField(card.capability, card.deviceValues) : undefined;
    return valueChoices(domain, supported, query, (option) => this.optionLabel(card.capabilityId, option));
  }

  /**
   * What one option of a value capability is called, in the language this Homey is set to.
   *
   * An autocomplete's rows are built at runtime, so they carry no translation of their own — while the
   * capability's own definition in the manifest carries every language the app ships, put there by the
   * generator. Reading the label back from there is what keeps the picker reading Dutch on a Dutch
   * Homey now that the options are supplied rather than declared. The card's English is the fallback,
   * for a capability the manifest does not name the option in.
   */
  private optionLabel(capabilityId: string, option: { id: string; label: string }): string {
    const values = (this.homey.manifest?.capabilities?.[capabilityId]?.values ?? []) as readonly {
      id?: string;
      title?: Record<string, string>;
    }[];
    const title = values.find((v) => v.id === option.id)?.title;
    return title?.[this.homey.i18n.getLanguage()] ?? title?.en ?? option.label;
  }

  /**
   * What {@link capabilitiesFor} needs to install a per-unit domain under the right variant: the
   * accepted set off the bound capability, and what the device already carries. See
   * `domainVariantId` in lib/capability-map.
   */
  private deviceDomains(): DeviceDomains {
    return {
      supported: (capability, field) => this.boundField(capability, field),
      installed: this.getCapabilities(),
    };
  }

  /**
   * The id this device carries a Flow card's capability under.
   *
   * The cards know a per-unit domain by its BASE id, and a robot carries the variant naming its own
   * levels (`domainVariantId` in lib/capability-map) — so the card asks for one id and the device holds
   * another. Every other capability answers itself.
   */
  private carried(capabilityId: string): string {
    if (this.hasCapability(capabilityId)) return capabilityId;
    return this.getCapabilities().find((id) => variantBaseOf(id) === capabilityId) ?? capabilityId;
  }

  /**
   * Bring a command capability to the value asked for, by running the SDK verb that causes it.
   *
   * The device's CURRENT value for the same property goes to the resolver, because the right verb
   * can depend on where the device is now: a paused robot asked to clean should carry on rather than
   * start again. A value with no verb behind it — `spot_cleaning` on a robot that has no spot-clean
   * command — is refused, so the picker says so instead of doing something else.
   */
  private async command(id: string, binding: Binding, value: unknown): Promise<void> {
    // Read as `pull` reads it: the flat namespace holds a decoding member's raw payload, never `paused`.
    const current = this.dev && readValue(binding, (accessor) => this.boundCapability(accessor), this.dev.getProperties());
    const method = binding.command?.(String(value), current);
    if (!method) {
      this.log(`write ${id} = ${String(value)}: no ${binding.capability} command reaches that state`);
      throw new Error(this.homey.__('error.action_unavailable'));
    }
    this.log(`write ${id} = ${String(value)} → ${binding.capability}.${method}() (currently ${String(current)})`);
    await this.runAction(binding.capability, method);
  }

  /**
   * Select a runtime-catalog entry — what moving the light-effect picker lands on.
   *
   * The picked value IS the catalog id, passed straight to the SDK verb by {@link runRawArg}; there is
   * no property to write, which is why this is not a `setProperty` route. Two refusals, both before
   * anything reaches the wire: a device that did not install the verb says so, and the seed entry says
   * that stopping an effect is not something the SDK can do — the light reports `0`, but no frame for
   * writing it has been reversed, so the honest answer is that this value cannot be selected rather
   * than a command that quietly does nothing.
   */
  private async select(id: string, binding: Binding, value: unknown): Promise<void> {
    if (!binding.select) {
      this.log(`write ${id} = ${String(value)}: this device installed no ${binding.capability} selector`);
      throw new Error(this.homey.__('error.action_unavailable'));
    }
    if (String(value) === NO_CATALOG_ENTRY) {
      this.log(`write ${id} = ${String(value)}: clearing an effect has no confirmed wire`);
      throw new Error(this.homey.__('error.no_effect_write'));
    }
    this.log(`write ${id} = ${String(value)} → ${binding.capability}.${binding.select}()`);
    await this.runRawArg(binding.capability, binding.select, value);
  }

  /**
   * Pull every bound property's current value and push it into Homey.
   *
   * Also re-checks the capability set, because a device's reads are evidence-gated: they are
   * installed only once it has actually reported the backing parameter. A device whose state lives
   * only on its realtime wire — a robot vacuum — can resolve with NOTHING installed if its first
   * report has not arrived yet, and the SDK's `deviceCapabilities` event fires off the cloud poll,
   * which such a device never appears in. Without this it would stay empty forever.
   *
   * A device whose bring-up failed is brought up again from here: Homey starts the app after a reboot
   * before the network answers, and the lookup that fails then succeeds minutes later. Not awaited,
   * because an event's Flow cards can be waiting on this refresh.
   */
  async refresh(): Promise<void> {
    if (this.preparing) return;
    if (!this.connected && this.eufyApp.client && Date.now() >= this.retryAt) {
      this.retryMs = Math.min(this.retryMs * 2 || RETRY_MIN_MS, this.eufyApp.readLagMs);
      this.retryAt = Date.now() + this.retryMs;
      void this.connect().catch((err: unknown) => this.error('bring-up retry failed', err));
      return;
    }
    await this.pull();
  }

  /**
   * Whether `connect()` is still deciding what this device looks like.
   *
   * True from construction until the first `connect()` finishes, and again for the length of every
   * later one (a re-login, a `reconnectDevices`). While it is set, nothing OUTSIDE `connect` may
   * refresh this device or move its availability — which is the difference between a tile that
   * appears finished and one the user watches assemble itself.
   *
   * The gate is needed because coming up is not a private matter: `app.ts` refreshes every device on
   * a timer, and the SDK pushes state and availability events the whole time. Each of those used to
   * reach {@link updateAvailability}, which calls `setAvailable()` as soon as the device looks
   * reachable — so a device was published seconds into a capability set that was still arriving, and
   * the rows then landed on a tile the user could already touch. `onInit` marks the wait with a
   * warning rather than unavailability, so this gate is the only thing holding the surface back.
   */
  private preparing = true;

  /** {@link refresh}, without the {@link preparing} gate — for `connect()`, which owns that state. */
  private async pull(): Promise<void> {
    if (!this.dev) return;
    await this.syncCapabilities();
    for (const [id, binding] of this.bindings) await this.publishRead(id, binding);
    await this.seedDrivenPower();
    await this.updateAvailability();
  }

  /**
   * Publish what one binding reads NOW. Read per binding rather than from one snapshot, because each
   * publish is awaited: a slow pass would otherwise put back a value a newer report has replaced.
   */
  private async publishRead(id: string, binding: Binding): Promise<void> {
    const read = this.dev?.getProperty(binding.property);
    const value = readValue(binding, (accessor) => this.boundCapability(accessor), { [binding.property]: read });
    if (isLapsedVital(id, value, this.boundCapability('smartSock')?.lastLiveSample, Date.now())) {
      if (this.hasCapability(id) && this.getCapabilityValue(id) !== null)
        await this.setCapabilityValue(id, null).catch((err: unknown) => this.error(`clear ${id}`, err));
      return;
    }
    if (value !== undefined) return this.publish(id, binding, value);
    // The SDK skips a battery health of 0, but Homey still holds one an older version published.
    if (id === 'eufy_battery_batteryhealth' && this.hasCapability(id) && this.getCapabilityValue(id) === 0)
      await this.setCapabilityValue(id, null).catch((err: unknown) => this.error(`clear ${id}`, err));
  }

  /**
   * Give a drive-only `onoff` a value, because Homey has no way to render the absence of one.
   *
   * A camera whose cloud record carries neither 1035 nor its 2001 alias gets `setEnabled` and no
   * `enabled` read, so `onoff` is installed from the setter alone (see `drivableWithoutRead`) and
   * nothing ever publishes to it. Homey holds it at `null` — and a `null` boolean draws as OFF. So a
   * camera that is running, answering, and streaming sits on the tile switched off, which is what a
   * tester reported for three of their six cameras.
   *
   * `true` is the honest seed rather than a guess: every other path in this app already reads "no
   * reading" as on — the camera's own `switchedOff()` tests `=== false` precisely so a camera with no
   * power switch is served normally — so this makes the tile agree with the behaviour instead of
   * contradicting it. eufy's own default for the parameter is on, too.
   *
   * ONLY where there is nothing to read, and only while nothing has been written. A device that
   * reports `enabled` binds it in the reads loop, never reaches here, and shows what it actually
   * says; a switch the user has flipped is stored by Homey, so the value is no longer `null` and this
   * leaves it alone. Should the read turn up later — the evidence for these is gated and arrives over
   * time — `syncCapabilities` upgrades the binding and the device's own answer takes over.
   */
  private async seedDrivenPower(): Promise<void> {
    if (!this.bindings.get('onoff')?.driveOnly) return;
    if (!this.hasCapability('onoff') || this.getCapabilityValue('onoff') !== null) return;
    this.log('onoff can be written but not read on this device; showing it as on until it is switched');
    await this.setCapabilityValue('onoff', true).catch((err: unknown) => this.error('seed onoff', err));
  }

  /**
   * Write one value to a Homey capability, applying the binding's read transform.
   *
   * A transform returning `undefined` means "this SDK value has no Homey representation" — the guard
   * mode enum is the live example — and leaves the capability untouched rather than clearing it.
   *
   * A binding may also DERIVE a second capability from the same raw value — `alarm_battery` from the
   * battery level — which is published here too, so it tracks and self-clears on every refresh.
   */
  async publish(id: string, binding: Binding, raw: unknown): Promise<void> {
    // NOT INSTALLED IS NOT A FAILURE, and this guard is what keeps the log honest.
    //
    // `this.bindings` is everything the manifest says this unit exposes, written before the matching
    // `addCapability` calls have landed — they are a round trip each. So a refresh arriving in that
    // window (the app's loop, an event, a Flow) walks bindings whose capability Homey does not have
    // yet, and `setCapabilityValue` answers `Invalid Capability`, which reads exactly like a mistyped
    // mapping. On real hardware six cameras coming up produced pages of those, one per reading, for
    // capabilities that were installed correctly moments later.
    //
    // Skipped silently rather than logged once, because the next refresh publishes the same value to
    // the capability that has by then arrived: nothing is lost and nothing was wrong. `rejected` is
    // deliberately not touched — marking it here would suppress the log for a genuine type mismatch
    // on the same id forever.
    if (!this.hasCapability(id)) return;

    if (binding.derive && this.hasCapability(binding.derive.id)) {
      const alarm = binding.derive.from(raw);
      if (this.getCapabilityValue(binding.derive.id) !== alarm) {
        await this.setCapabilityValue(binding.derive.id, alarm as never).catch((err: unknown) =>
          this.error(`setCapabilityValue ${binding.derive!.id}`, err),
        );
      }
    }

    // A read the SDK says disagrees with its own setter is not published: acting on it would flip the
    // control back to a value the device does not really hold. The write still works, so the displayed
    // state stays the last write — see `markUnreflected`.
    if (this.unreflected?.has(`${binding.capability}.${binding.property}`)) return;

    // A camera's power with no report behind it is the SDK answering the product description's default
    // ("on"), not the camera. It may fill an empty tile, but never replace a value Homey holds: a camera
    // switched off from Homey would read as on again once its write hold lapsed, and on every restart.
    // shortcut: names the one member the SDK reads from a default; ask the SDK to state it when a second appears.
    if (binding.capability === 'camera' && binding.property === 'enabled' && !this.dev?.getProperty('enabled') && this.getCapabilityValue(id) !== null) return;

    // A looked-up read is an id into a catalog fetched from eufy, published as the NAME it stands for.
    // Asynchronous, which is why it is not a `read` transform: those are pure functions of the value.
    const value = binding.lookup
      ? await this.lookedUp(binding, raw)
      : binding.timestamp
        ? localTime(raw, this.homey.i18n.getLanguage(), this.homey.clock.getTimezone())
        : binding.read
          ? binding.read(raw as never)
          : raw;
    if (value === undefined) return;
    if (!this.writeHold.admits(id, value)) return;

    const previous = this.getCapabilityValue(id);
    // A value with a named domain has a "<name> became [[value]]" card, fired once the change has
    // landed. Whether this report IS a change is judged against the device's last report — see
    // `valueEntered` — because a change made from Homey has already been committed to the capability.
    const entered = valueEntered(this.reported.get(id), previous, value);
    this.reported.set(id, value);
    if (previous !== value) {
      // A power state or guard mode changed by a REPORT rather than a write is the line a "it switched itself back"
      // diagnostics log needs, with the read it came from.
      if (id === 'onoff' || id === GUARD_MODE_ID) this.log(`report ${id} ${String(previous)} → ${String(value)}`, this.readEvidence(id, binding));
      await this.setCapabilityValue(id, value as never).catch((err: unknown) => {
        // ONCE per capability. A rejection is a property of the mapping, not of the moment: the same
        // value arrives on every refresh, so logging each one buries the rest of the log — on real
        // hardware a single mistyped property produced an eight-line stack trace every thirty seconds,
        // on two devices, forever. The first one says everything the tenth would.
        if (this.rejected?.has(id)) return;
        (this.rejected ??= new Set()).add(id);
        // Name the value AND its type. Homey rejects a value of the wrong type for a capability, and
        // the only symptom is a control that never fills in — a bare error message does not say which
        // of the two sides is wrong.
        this.error(
          `setCapabilityValue ${id} rejected ${typeof value} ${JSON.stringify(value)}` +
            ` (from ${binding.capability}.${binding.property} = ${typeof raw} ${JSON.stringify(raw)});` +
            ' further rejections of this capability are not logged',
          err,
        );
      });
    }
    if (entered) await this.fireValueTrigger(id, value);
    // Fired here and not on the SDK's event, which is raised for only some of the ways a mode arrives:
    // a station's param table and the cloud poll move it silently. Once per change, after it has landed.
    if (entered && id === GUARD_MODE_ID) await this.fireTriggers('armingModeChanged', undefined, {});
  }

  /**
   * Fire a value capability's "became" trigger, guarded by what the generator actually produced.
   *
   * Same guard as {@link fireTriggers}, for the same reason: a capability with no card — most of them
   * — reaching `.trigger()` throws "Invalid Flow Card ID", and these move on every refresh.
   */
  private async fireValueTrigger(capabilityId: string, value: unknown): Promise<void> {
    const card = valueCardFor(this.tile, variantBaseOf(capabilityId) ?? capabilityId);
    if (!card?.triggerId) return;
    try {
      await this.homey.flow.getDeviceTriggerCard(card.triggerId).trigger(this, {}, { [VALUE_ARG]: String(value) });
    } catch (err) {
      this.error(`flow card "${card.triggerId}" failed — run \`npm run gen:flow\``, err);
    }
  }

  /**
   * Install the option domain for a runtime-catalog capability, then answer the id to publish.
   *
   * See `LOOKUPS` in lib/capability-map.ts. The value is a catalog id and the domain is the catalog,
   * fetched per account and cached on the app — so this costs nothing per refresh once it has arrived.
   * The domain has to be installed BEFORE the value: Homey rejects an enum value outside it, and the
   * only symptom of that is a picker that never fills in.
   *
   * `setCapabilityOptions` is documented as expensive, so it runs only when the domain actually
   * differs from the one already installed — which, with an hour-long catalog cache, is once per
   * start plus whenever an effect appears or disappears from the account gallery.
   */
  private async lookedUp(binding: Binding, raw: unknown): Promise<string | undefined> {
    if (binding.lookup !== 'lightEffect') return undefined;
    const id = Number(raw);
    if (!Number.isFinite(id)) return undefined;
    await this.syncCatalogOptions(binding.id, id);
    return String(id);
  }

  /**
   * Widen a runtime-catalog capability's enum domain to the account's gallery.
   *
   * Homey renders an enum capability from its `values`, which the manifest can only seed
   * ({@link CATALOG_SEED}) because the gallery exists only at runtime. `values` is a documented enum
   * capability option and `setCapabilityOptions` is what sets a device's options, so the domain is
   * installed here, per device, once the catalog is known.
   *
   * A fetch that fails answers the last good list or an empty one, and an empty gallery leaves the
   * seeded domain alone rather than replacing it with nothing: the reported id still has to be
   * publishable. Failure is logged and swallowed — a picker that is merely narrow beats a refresh
   * that stops.
   */
  private async syncCatalogOptions(id: string, running: number): Promise<void> {
    if (!this.hasCapability(id)) return;
    try {
      const values = await this.eufyApp.lightEffectDomain(running);
      if (values.length <= CATALOG_SEED.length) return;
      if (installedDomain(this.capabilityOptions(id)) === domainKey(values)) return;
      this.log(`effect domain for ${id}: ${values.length} entries`);
      await this.setCapabilityOptions(id, { values });
    } catch (err) {
      this.error(`could not install the effect domain for ${id}`, err);
    }
  }

  /**
   * This device's installed options for a capability, or `{}` where it has none.
   *
   * `getCapabilityOptions` THROWS `Invalid Capability` for a capability that carries no options —
   * which is not the same thing as a capability the device does not have. Every capability here is
   * added at runtime and the driver manifest declares no `capabilitiesOptions`, so until something
   * installs a domain there is no options entry to read and the getter throws on a capability the
   * device is holding perfectly well.
   *
   * That threw out of {@link syncCatalogOptions} BEFORE the `setCapabilityOptions` that would have
   * created the entry, so the domain could never be installed and the failure repeated on every
   * refresh — a stack trace every thirty seconds, forever, for a light whose picker stayed stuck at
   * the seeded entry. Reading it as "no options yet" is what lets the first install happen; from
   * then on the entry exists and the comparison does its job.
   */
  private capabilityOptions(id: string): { values?: { id?: string }[]; title?: unknown } {
    try {
      return (this.getCapabilityOptions(id) ?? {}) as { values?: { id?: string }[]; title?: unknown };
    } catch {
      return {};
    }
  }

  /** Capabilities whose rejection has already been reported — see {@link publish}. */
  private rejected?: Set<string>;

  /** Homey capability id → the value the device last reported for it, this process — see {@link publish}. */
  private readonly reported = new Map<string, unknown>();

  /**
   * Reconcile only when the derived capability set has actually changed.
   *
   * Called on every refresh, so it must be cheap in the common case: `describe()` reads property
   * descriptors off the bound object and the comparison is a set difference, with
   * `addCapability` — the expensive part — reached only on a real change.
   */
  private async syncCapabilities(): Promise<void> {
    if (!this.dev) return;
    // A reconcile in flight is already installing what this pass would ask for, and its adds are not
    // visible in `getCapabilities()` until they land — so diffing now reports every one of them as
    // missing and reports it again on the next refresh, for as long as the run takes.
    if (this.reconciler.busy) return;
    const manifest = this.dev.describe();
    const { capabilities, bindings } = capabilitiesFor(manifest, this.tile, this.deviceDomains(), ownsItsSession(this.eufyApp.client, this.sn), !isCloud(this.homey), this.guardMode);
    // Against what the DEVICE has, not against `bindings`. Bindings used to be a fair proxy for the
    // installed set — every capability had one — and then detection alarms arrived, which have a
    // capability and deliberately NO binding, because they are fed by events rather than published
    // from a property. Diffing against bindings therefore reported all eleven of them as missing on
    // every refresh, forever: this logged "capability set changed", called reconcile, and reconcile —
    // which diffs against `getCapabilities()` and was right — found nothing to do. Hence a steady
    // stream of the message with no add ever following it.
    const { add } = capabilityDiff(this.getCapabilities(), capabilities);
    // A capability installed from its setter alone is provisional: the id is already present, so the
    // diff above is empty on the pass where its READ finally arrives, and the binding would keep its
    // setter-only shape forever — a control that works but never shows what the device is doing. The
    // evidence for these reads turns up over time (that is the whole reason they are gated), so the
    // ordinary refresh IS the probe; this is what lets its answer land.
    const upgraded = [...this.bindings].filter(([id, b]) => b.driveOnly && bindings.get(id)?.driveOnly !== true);
    const superseded = supersededVariants(this.getCapabilities(), capabilities);
    const withheld = withheldInstalled(this.getCapabilities(), capabilities);
    if (!add.length && !upgraded.length && !superseded.length && !withheld.length) return;
    if (upgraded.length) this.log('now readable, not just drivable:', upgraded.map(([id]) => id).join(', '));
    else this.log('capabilities arrived:', add.join(', '));
    await this.reconcileCapabilities();
  }

  /**
   * Run one of the SDK's own actions on this device — what a Flow action card lands on.
   *
   * See {@link resolveAction} for why the manifest is consulted rather than the method called blind.
   * `values` are the Flow card's own arguments, keyed by name; they are positioned against the
   * arguments THIS device publishes, not against what the card was generated from, so a card that has
   * drifted from the device refuses rather than sending a wrong frame.
   *
   * `times` repeats the call for a STEPPED action — the SDK's pan/tilt verbs move one step each, so a
   * "pan left 3 steps" card calls the one-step method three times. The count is clamped and the
   * refresh runs once at the end rather than after every step.
   */
  /**
   * Whether this device installed an SDK action — the test {@link runAction} applies before it calls
   * one, answered without calling it: the action resolves from `describe()` with its arguments stated,
   * and the bound capability carries the method.
   */
  hasAction(capability: string, method: string): boolean {
    if (!this.dev) return false;
    const resolved = resolveAction(this.dev.describe(), capability, method);
    return Boolean(resolved && typeof this.boundCapability(resolved.accessor)?.[method] === 'function');
  }

  /** The alarm types the last "Sound the alarm" sent, for "Stop the alarm" — see {@link stopAlarmTypes}. */
  private soundedAlarmTypes?: unknown;

  /** The pending early stop or next sounding of a timed alarm — see {@link alarmNext}. */
  private alarmTimer?: NodeJS.Timeout;

  /** Counts the alarm cards run, so one still being sent when a later one arrives plans nothing after it. */
  private alarmRun = 0;

  async runAction(
    capability: string,
    method: string,
    values: Readonly<Record<string, unknown>> = {},
    times = 1,
  ): Promise<void> {
    if (!this.dev) throw new Error(this.homey.__('error.unreachable'));

    const resolved = resolveAction(this.dev.describe(), capability, method);
    // Either card ends whatever an earlier "Sound the alarm" still had planned, or is about to plan.
    if (capability === 'siren' && (method === 'trigger' || method === 'stop')) {
      this.homey.clearTimeout(this.alarmTimer);
      this.alarmRun++;
    }
    const alarmRun = this.alarmRun;
    if (resolved && capability === 'siren' && method === 'trigger') {
      values = { ...values, types: alarmTypes(this.tile, values.types, resolved.args) };
      this.soundedAlarmTypes = values.types;
    }
    if (resolved && capability === 'siren' && method === 'stop' && values.types === undefined) {
      values = { ...values, types: stopAlarmTypes(this.soundedAlarmTypes, resolved.args) };
    }
    const args = resolved && actionArguments(resolved.args, values);
    const bound = resolved ? this.boundCapability(resolved.accessor) : undefined;
    const fn = bound?.[method];
    if (!args || typeof fn !== 'function') {
      this.log(`action ${capability}.${method} is not available on this device`);
      throw new Error(this.homey.__('error.action_unavailable'));
    }

    const repeats = Math.min(50, Math.max(1, Math.round(Number(times) || 1)));
    this.log(`action ${capability}.${method}(${args.map((a) => JSON.stringify(a)).join(', ')})${repeats > 1 ? ` ×${repeats}` : ''}`);
    await this.guardOp(`${capability}.${method}`, async () => {
      for (let i = 0; i < repeats; i++) {
        await this.bounded((fn as (...a: unknown[]) => Promise<void>).apply(bound, args), `${capability}.${method}`);
      }
    });
    const next = capability === 'siren' && method === 'trigger' ? alarmNext(values.seconds) : undefined;
    if (next && alarmRun === this.alarmRun) {
      const then = next.then === 'trigger' ? { types: values.types, seconds: next.seconds } : {};
      this.alarmTimer = this.homey.setTimeout(
        () => void this.runAction('siren', next.then, then).catch((err: unknown) => this.error('timed alarm', err)),
        next.afterMs,
      );
    }
    // The device answers on its realtime wire, not to the command, so nothing has moved yet. Refresh
    // anyway: it costs one property read, and it is what picks up a state that landed while we waited.
    await this.refresh();
  }

  /**
   * Run an operation that lives on the CLIENT rather than on a capability.
   *
   * `reboot` is not in any capability module, so `describe()` cannot report it and `runAction` cannot
   * reach it. The SDK refuses a serial that is not a HomeBase rather than doing nothing, so the
   * refusal arrives as a throw — logged with the SDK's own reason, and re-thrown as the same sentence
   * every other unavailable action gives, since the Flow editor is not the place for a device-type
   * diagnostic.
   */
  async runClientAction(method: ClientAction['method']): Promise<void> {
    if (method !== 'reboot') throw new Error(this.homey.__('error.action_unavailable'));
    const eufy = this.eufyApp.client;
    if (!eufy) throw new Error(this.homey.__('error.not_signed_in'));
    this.log(`client action ${method}`);
    try {
      await this.bounded(eufy[method](this.sn), `client ${method}`);
    } catch (err) {
      this.error(`${method} refused`, err);
      throw new Error(this.homey.__('error.action_unavailable'));
    }
  }

  /**
   * Answer a Flow condition that reads no capability — see `CLIENT_CONDITIONS` in lib/flow.ts.
   *
   * Who was detected is answered here, where the detection is. The Event image is a camera's, so
   * `EufyCameraDevice` answers that and this is the floor under it. A card is only
   * declared on the tiles whose devices can answer, so reaching here at all means a stale compose
   * file — the same "unavailable" sentence every other card gives, not a raw Homey error in front of
   * the user.
   */
  async runClientCondition(question: ClientQuestion, values: Record<string, unknown>): Promise<boolean> {
    if (question === 'detectedPerson') return isPerson(this.lastPerson, values[PERSON_TOKEN]);
    throw new Error(this.homey.__('error.action_unavailable'));
  }

  /**
   * Hold a detection's Flow cards until the detection's own Event image is retained, when the device
   * is set to — see `EVENT_IMAGE_WAIT_SETTING` in lib/preferences.ts. Never stops the cards firing:
   * the wait only decides WHEN they fire.
   *
   * The floor, for a device with no Event image: nothing to wait for, so the cards fire at once.
   */
  async awaitTriggerImage(): Promise<void> {}

  /**
   * Set a writable-boolean capability from a Flow action.
   *
   * Goes through `triggerCapabilityListener` rather than `setCapabilityValue`, so it runs the very
   * write listener a tile tap would (see {@link registerWriteListeners}) — one path to the device for
   * both surfaces. A device that does not carry this capability gives the same "unavailable" sentence
   * every other card gives, rather than a raw Homey error in the Flow editor.
   */
  async setToggle(capabilityId: string, on: boolean): Promise<void> {
    if (!this.hasCapability(capabilityId)) throw new Error(this.homey.__('error.action_unavailable'));
    await this.triggerCapabilityListener(capabilityId, on);
  }

  /** Whether a writable-boolean capability is on right now — what its Flow condition answers. */
  isToggleOn(capabilityId: string): boolean {
    if (!this.hasCapability(capabilityId)) throw new Error(this.homey.__('error.action_unavailable'));
    return this.getCapabilityValue(capabilityId) === true;
  }

  /**
   * Set a value capability from its Flow card — the same path a tile's own picker or slider takes.
   *
   * The card's argument arrives as Homey rendered it: a dropdown hands back the option id as a STRING,
   * an autocomplete the whole chosen row, and a number field a number, while the capability wants
   * whatever its own declared type is. An enum capability's values ARE strings (they are JSON object
   * keys), so a picked id needs no conversion; a number one is coerced, because a number field's value
   * can still arrive as text.
   *
   * A device that does not carry the capability refuses rather than writing nothing: the card exists
   * for the whole tile, and only some of its devices report the property behind it.
   */
  async setValue(card: ValueCard, chosen: unknown): Promise<void> {
    const id = this.carried(card.capabilityId);
    if (!this.hasCapability(id)) throw new Error(this.homey.__('error.action_unavailable'));

    // An autocomplete argument arrives as the whole chosen row; a dropdown, and a Flow built before the
    // card's argument became an autocomplete, as the id itself. See `chosenValue`.
    const raw = chosenValue(chosen);

    // A NARROWED write has no capability listener to trigger: the capability is read-only, because its
    // picker lists every value the device can REPORT and only some of those can be sent. So the card
    // writes straight through the binding, over the domain the card itself offered.
    //
    // The domain is re-checked here rather than trusted from the card. A Flow holds the id a user picked
    // when they built it, and a device that installs a narrower setter than the card was generated
    // against would otherwise send a value the SDK refuses — which on a fire-and-forget wire is worse
    // than a refusal the user can read.
    const binding = this.bindings.get(id);
    if (binding?.setValues) {
      if (!binding.setValues.map(String).includes(String(raw))) {
        this.log(`write ${id} = ${String(raw)}: this device does not accept that value`);
        throw new Error(this.homey.__('error.action_unavailable'));
      }
      return this.writeBound(id, binding, String(raw));
    }

    if (card.type === 'number') {
      const value = Number(raw) / (card.per ?? 1);
      if (!Number.isFinite(value)) throw new Error(this.homey.__('error.action_unavailable'));
      await this.triggerCapabilityListener(id, value);
      return;
    }
    await this.triggerCapabilityListener(id, String(raw));
  }

  /**
   * Whether a value capability currently holds the value a Flow condition names.
   *
   * Compared as text on both sides. The card's option ids are strings and the capability's value may
   * be a string or a number depending on its type, and a condition that answered `false` because `2`
   * is not `"2"` would be a card that silently never matches.
   */
  valueIs(capabilityId: string, expected: unknown): boolean {
    const id = this.carried(capabilityId);
    if (!this.hasCapability(id)) throw new Error(this.homey.__('error.action_unavailable'));
    return String(this.getCapabilityValue(id) ?? '') === String(expected ?? '');
  }

  /**
   * Whether a numeric value capability is currently ABOVE the threshold a Flow condition names.
   *
   * The card reads "<name> is above [[value]]", with Homey inverting it for "below" — so this answers
   * the one direction and the inversion is the platform's, exactly as a toggle's is-condition works.
   *
   * With no reading there is no answer, so the condition throws: Homey's inversion would turn a `false`
   * here into a true "is below" for a value nobody has seen.
   */
  valueExceeds(capabilityId: string, threshold: unknown): boolean {
    if (!this.hasCapability(capabilityId)) throw new Error(this.homey.__('error.action_unavailable'));
    const current = this.getCapabilityValue(capabilityId);
    if (current === null || current === undefined) throw new Error(this.homey.__('error.not_ready'));
    return Number(current) > Number(threshold);
  }

  /**
   * Bound an SDK operation in time, so a Flow action or a tile tap cannot hang on an offline device.
   *
   * The racing logic lives in {@link withTimeout}, testable on its own; this supplies Homey's clock,
   * the localized error, and a log line. See {@link OPERATION_TIMEOUT_MS}.
   */
  private bounded<T>(op: Promise<T>, label: string): Promise<T> {
    return withTimeout(
      op,
      OPERATION_TIMEOUT_MS,
      () => new Error(this.homey.__('error.device_timeout')),
      this.clock,
      () => this.log(`operation timed out after ${OPERATION_TIMEOUT_MS}ms: ${label}`),
    );
  }

  /**
   * Homey's own clock, as {@link withTimeout} wants it.
   *
   * Homey's, not the global — it clears its timers on app teardown, so a bound left running cannot hold
   * the app open. Named here rather than built at each call site so every bound in this class uses the
   * same one.
   */
  private get clock(): TimeoutClock {
    return {
      setTimeout: (fn, ms) => this.homey.setTimeout(fn, ms),
      clearTimeout: (h) => this.homey.clearTimeout(h as never),
    };
  }

  /**
   * Properties whose READ silently disagrees with their own setter on this device — see the SDK's
   * `unreflectedMembers`. The write still works; the read is the thing not to trust (a camera turned
   * off via the privacy-envelope wire still reads as on). `publish` skips these, so the control shows
   * the last write rather than a value that contradicts it.
   *
   * Computed from the LIVE bound object, because whether a member reflects its setter is a per-family
   * fact the manifest alone does not carry.
   */
  private unreflected?: Set<string>;

  private markUnreflected(manifest: { details?: readonly { capability: string; accessor?: string }[] }): void {
    const set = new Set<string>();
    for (const detail of manifest.details ?? []) {
      const bound = detail.accessor ? this.boundCapability(detail.accessor) : undefined;
      if (!bound) continue;
      for (const member of unreflectedMembers(bound)) set.add(`${detail.capability}.${member}`);
    }
    if (set.size) this.log('reads that disagree with their setter (not trusted):', [...set].join(', '));
    this.unreflected = set;
  }

  /**
   * Whether capability `id` is bound to a read the SDK names in `unreflectedMembers` on this device.
   *
   * `publish` never writes such a read, so the capability's value is the last write from Homey (or
   * whatever it held before the read was marked), not the device's state. `false` for an id with no
   * binding, or before the first reconcile has marked anything.
   */
  protected untrustedRead(id: string): boolean {
    const binding = this.bindings.get(id);
    return binding !== undefined && this.unreflected?.has(`${binding.capability}.${binding.property}`) === true;
  }

  /** Operations the device has said it does not support — asked once, then never again. */
  private blockedOps?: Set<string>;

  /**
   * Run an SDK operation once the device has not already refused it, latching a refusal so it is not
   * asked again.
   *
   * `CapabilityNotSupportedError` is the SDK saying "this unit cannot do this" — a fact, not a moment,
   * so re-asking only produces the same throw and, on a Flow that fires often, a stream of them. The
   * op is recorded and every later attempt fails fast with the same sentence every unavailable action
   * gives, without touching the device.
   */
  private guardOp<T>(key: string, run: () => Promise<T>): Promise<T> {
    return runGuarded({
      key,
      blocked: (this.blockedOps ??= new Set()),
      run,
      isUnsupported: (err) => err instanceof CapabilityNotSupportedError,
      unsupportedError: () => new Error(this.homey.__('error.action_unavailable')),
      log: (message, err) => (err === undefined ? this.log(message) : this.log(message, err)),
    });
  }

  /** The bound capability object behind a manifest accessor (`dev.vacuumClean()`), if it is installed. */
  private boundCapability(accessor: string): Record<string, unknown> | undefined {
    const get = (this.dev as unknown as Record<string, unknown>)[accessor];
    return typeof get === 'function' ? (get as () => Record<string, unknown> | undefined).call(this.dev) : undefined;
  }

  /**
   * What the latest push said about who was seen: its claim, or the keys of a push that made none.
   *
   * The SDK emits `push` and then every event decoded from it in ONE synchronous handler, so at the
   * moment an event is DELIVERED this is the push behind it. It stops being that at the handler's
   * first `await`: one socket read can hold several pushes, and the next one is delivered — and
   * replaces this — before the first event's continuation runs. So {@link onEufyEvent} takes it
   * before it awaits anything and hands it down, and nothing later reads the field.
   *
   * Replaced whole rather than mutated, which is what lets a holder keep the push it was taken from.
   * The claim rather than the whole payload: that is all any card wants, and a whole push retained
   * per device is a push retained forever. The keys are kept on the same terms — a list of key names
   * is bounded and carries no image, url or serial, and it is the whole of what
   * `FaceRoster.noteUnclaimedPush` needs to say which field a camera actually populates.
   */
  private seen: SeenPerson = {};

  /** The name on the last person detection whose cards fired; empty when the camera did not recognise them. */
  private lastPerson = '';

  /** A raw push arrived. See {@link seen}. */
  async onEufyPush(push: unknown): Promise<void> {
    const keys = new Set<string>();
    const claim = personClaimFrom((push as { payload?: unknown } | undefined)?.payload, keys);
    this.seen = claim ? { claim } : { unclaimedKeys: [...keys] };
  }

  /**
   * What a detection has to have in hand before its state is set and its cards fire.
   *
   * The floor, for a device with nothing to prepare.
   */
  protected async beginDetection(): Promise<void> {}

  /** Whether an alarm this device reported has not been reported stopped, for the "alarm turned off" card. */
  private alarmSounding = false;

  /** A semantic event arrived for this device. */
  async onEufyEvent(event: unknown): Promise<void> {
    const name = (event as { eventName?: string } | undefined)?.eventName;
    const seen = this.seen;
    if (name && isDetection(name)) await this.beginDetection();
    if (name && isDetection(name)) this.detectedMs = Date.now();
    // The latch first: a Flow triggered by the card may read the capability in its condition, and a
    // trigger that fires before the state it describes is a race the user sees as a flaky Flow.
    if (name) this.latch.trip(name);
    if (name) this.recordActivity(name, event);
    // eufy pushes a stop only for an alarm stopped in its app. A guard mode change ends one as well.
    if (name === 'alarm') {
      const phase = (event as { phase?: unknown }).phase;
      if (phase === 'triggered' || phase === 'stopped') this.alarmSounding = phase === 'triggered';
    } else if (name === 'armingModeChanged' && this.alarmSounding) {
      this.alarmSounding = false;
      await this.fireTriggers('alarm', { phase: 'stopped' }, seen).catch((err: unknown) => this.error('flow triggers for the alarm ending', err));
    }
    // The guard mode's card fires from `publish`, when the capability takes the new mode.
    const carded = name && !(name === 'armingModeChanged' && this.hasCapability(GUARD_MODE_ID));
    const fire = async (): Promise<void> => {
      if (carded) await this.fireTriggers(name, event, seen).catch((err: unknown) => this.error(`flow triggers for ${name}`, err));
    };
    // A detection's cards start here and are awaited last: a device set to wait for the Event image holds
    // them for up to MAX_WAIT_SECONDS, and the state updates below must not wait with them. Any other
    // event reports state, so its cards fire once that state is on the capability a Flow will read.
    const fired = name && isDetection(name) ? fire() : undefined;
    // After the cards, which clear the last person: a name read before that would be wiped by them.
    if (name === 'personDetected' && !seen.claim) {
      const at = Date.now();
      void fired?.then(() => this.nameFromRecords(at));
    }
    // A low-battery alert is state, not a detection: set the persistent alarm at once rather than wait
    // for the next poll. On a device that reports a level, the refresh below reconciles it from the
    // real percentage; on one that does not, this is the only signal there is. See lib/capability-map.ts.
    if (name === 'batteryAlert' && eventCardFires(name, event) && this.hasCapability('alarm_battery')) {
      await this.setCapabilityValue('alarm_battery', true).catch((err: unknown) => this.error('alarm_battery', err));
    }
    // The event says which way the bolt went; one that warns about something else leaves it unchanged.
    if (name === 'lockState' && this.hasCapability('locked')) {
      const locked = (event as { locked?: unknown } | undefined)?.locked;
      if (typeof locked === 'boolean') {
        await this.setCapabilityValue('locked', locked).catch((err: unknown) => this.error('locked', err));
      }
    }
    await (this.driver as { onEufyEvent?: (d: EufyDeviceBase, e: unknown) => Promise<void> }).onEufyEvent?.(this, event);
    // An event usually means a property moved too; the SDK has already applied it to the device.
    // A failed refresh is logged rather than thrown, so it cannot cost the event its cards.
    await this.refresh().catch((err: unknown) => this.error('refresh after an event', err));
    await (fired ?? fire());
  }

  /** Add the event to the app's activity record, when it is one. See lib/activity.ts. */
  private recordActivity(name: string, event: unknown): void {
    const kind = activityKind(name, event);
    if (kind) this.eufyApp.activity?.record({ sn: this.sn, name: this.getName(), tile: this.tile, kind });
  }

  /**
   * Fire the Flow cards for one semantic event: its own, the generic detection card, and any client
   * trigger that rides it.
   *
   * Guarded by what the generator actually produced. The SDK emits generic events beside the semantic
   * ones — `propertyChanged`, and a light's whole-state `smartLightState` — that get no trigger card by
   * design; firing one throws "Invalid Flow Card ID", which on a property that moves often is a steady
   * stream of log noise for a card nobody declared. So only card-backed events reach `.trigger()` — the
   * same `cardEventsForTile` set the generator writes from, so the two cannot drift. The lookup can
   * still throw (a stale compose file), so each is attempted independently and errors are logged.
   *
   * Every event that fires at least one card logs the event name and the cards it fired, so a report of
   * a Flow that did not run says which detection arrived and which cards it reached.
   */
  private async fireTriggers(event: string, payload: unknown, seen: SeenPerson): Promise<void> {
    const tile = this.tile;
    const specific = hasTriggerCard(tile, event) && eventCardFires(event, payload);
    const generic = isDetection(event) && hasAnyDetectionCard(tile);
    const client = clientTriggersFor(tile, event).filter((t) => this.clientTriggerFires(t.kind, payload, seen));
    if (!specific && !generic && !client.length) return;
    this.log(`flow: ${event} → ${[...(specific ? [triggerIdFor(tile, event)] : []), ...client.map((t) => t.id), ...(generic ? [anyDetectionIdFor(tile)] : [])].join(', ')}`);

    const fire = async (id: string, tokens: Record<string, unknown>): Promise<void> => {
      try {
        await this.homey.flow.getDeviceTriggerCard(id).trigger(this, tokens, {});
      } catch (err) {
        this.error(`flow card "${id}" for ${event} failed — run \`npm run gen:flow\``, err);
      }
    };

    const tokens = await this.tokensFor(event, seen);
    if (isDetection(event)) await this.awaitTriggerImage();
    // Set as the cards fire, so their Flows ask about this detection. A stranger clears the name.
    if (event === 'personDetected' || event === 'strangerDetected') this.lastPerson = String(tokens[PERSON_TOKEN] ?? '');
    if (specific) await fire(triggerIdFor(tile, event), tokens);
    // The narrowed cards, with the same tokens as the event's own: a client trigger is that event
    // seen through a distinction the semantic name does not carry, not a different occasion.
    for (const trigger of client) await fire(trigger.id, this.clientTokens(trigger, payload) ?? tokens);
    // Only `type` here: the generic card declares that and nothing else, and a token a card did not
    // declare is at best ignored and at worst a rejected trigger. The name is the one the detection is
    // PRESENTED as, so a Flow comparing the token against a kind sees what its card is called.
    if (generic) await fire(anyDetectionIdFor(tile), { type: presentedDetection(event) });
  }

  /** When the running {@link nameFromRecords} stops looking; in the past when none runs. */
  private namingUntil = 0;

  /** The event records {@link nameFromRecords} already fired for. */
  private namedRecords = new Set<string>();

  /**
   * Fire the known-person card for whoever a standalone doorbell's event records name.
   *
   * Such a doorbell recognises faces on its own, and its person push says nothing about who: the name is
   * only in the event record, which lands after the push. So "A person was detected" fires at once with a
   * blank tag, and this card follows when the record has the name. Each record fires once; a detection
   * during the wait extends it rather than starting a second one.
   */
  private async nameFromRecords(at: number): Promise<void> {
    const eufy = this.eufyApp.client;
    const card = clientTriggersFor(this.tile, 'personDetected').find((t) => t.kind === 'knownPerson');
    const stationSn = (this.dev as { stationSn?: string } | undefined)?.stationSn ?? this.sn;
    if (!eufy || !card || this.tile !== 'doorbell' || stationSn !== this.sn) return;

    const running = this.namingUntil > Date.now();
    this.namingUntil = Date.now() + RECORD_WAIT_MS;
    if (running) return;

    const from = at - RECORD_LEAD_MS;
    let seen = 0;
    let named = 0;
    try {
      while (Date.now() < this.namingUntil) {
        await new Promise((resolve) => this.homey.setTimeout(resolve, RECORD_POLL_MS));
        const inWindow = (await eufy.getEventRecords(this.sn, from, Date.now())).filter((r) => r.startTime >= from);
        const records = inWindow.filter((r) => r.faces.length);
        seen = inWindow.length;
        named = records.length;
        for (const { eventId, faces } of records.sort((a, b) => a.startTime - b.startTime)) {
          if (this.namedRecords.has(eventId)) continue;
          this.namedRecords.add(eventId);
          for (const { name } of faces) {
            this.log(`flow: event record names someone → ${card.id}`);
            this.lastPerson = name;
            await this.homey.flow.getDeviceTriggerCard(card.id).trigger(this, { [PERSON_TOKEN]: name }, {});
          }
        }
        // The window only moves forward, so a record outside it cannot come back.
        this.namedRecords = new Set(records.map((r) => r.eventId));
      }
      this.log(`[faces] ${seen} event record(s) for the detection, ${named} naming someone`);
    } catch (err) {
      this.namingUntil = 0;
      this.error('reading who was recognised from the event records', err);
    }
  }

  /**
   * Whether the narrowing a client trigger declares holds for the detection in hand.
   *
   * The runtime half of {@link CLIENT_TRIGGERS}: the table is manifest copy and cannot see a device,
   * so the decision lives here and the two meet on the kind.
   *
   * `knownPerson` asks whether the push named WHO, which is the fact `personDetected` folds away —
   * an `IDENTITY_PERSON_DETECTION` carries the identity fields {@link seen} is read from and a
   * bare face detection carries none. It deliberately does not ask whether the roster could put a
   * NAME to the id: the camera recognising an enrolled face is the fact the card is about, and an
   * account whose faces live on the HomeBase has no names to look up at all (see lib/faces.ts).
   *
   * `alarmOff` asks whether the alarm event's own `phase` reports the stop.
   */
  private clientTriggerFires(kind: ClientTriggerKind, payload: unknown, seen: SeenPerson): boolean {
    const phase = (payload as { phase?: unknown } | undefined)?.phase;
    switch (kind) {
      case 'knownPerson':
        return seen.claim !== undefined;
      case 'alarmOff':
        return phase === 'stopped';
      case 'alarmCountdown':
        return phase === 'delayed';
      case 'lockMoved':
        return eventCardFires('lockState', payload);
      case 'lockWarning':
        return lockWarningOf(payload) !== undefined;
    }
  }

  /** The tokens of a client trigger that says more than its event's own card, or `undefined` for that card's. */
  private clientTokens(trigger: ClientTrigger, payload: unknown): Record<string, unknown> | undefined {
    if (trigger.kind !== 'lockWarning') return undefined;
    return { [LOCK_WARNING_TOKEN]: this.homey.__(`lock_warning.${lockWarningOf(payload)}`) };
  }

  /**
   * The tokens a card carries beyond its own name.
   *
   * Only `personDetected` has any: it is the one event where the push says WHO, and the semantic
   * event drops it. An empty string rather than an omitted token, because Homey requires every
   * declared token to be present — a person the camera did not recognise gives a blank tag, which is
   * what a Flow comparing against a name should see.
   */
  private async tokensFor(event: string, seen: SeenPerson): Promise<Record<string, unknown>> {
    if (event !== 'personDetected') return {};
    const person = await this.eufyApp.faces.nameFor(seen.claim);
    // A blank tag is the right token and a dead end to debug: it is what a camera that recognised
    // nobody gives, and also what one reporting an identity under a key this app does not read
    // gives. Reported once, with the keys the push did carry, so the two can be told apart off a
    // real device rather than guessed at here.
    if (!person) this.eufyApp.faces.noteUnclaimedPush(seen.unclaimedKeys);
    return { [PERSON_TOKEN]: person ?? '' };
  }

  /** The robot's map as the app holds it — see lib/vacuum-map.ts `holdMap`. */
  private heldMap?: VacuumMapSnapshot;

  /** When the drawn map last changed — a new plane, room plane, room list or zone set. */
  private mapChangedMs?: number;

  /** The SDK announced a change to this robot's map. Held by reference: the SDK's objects, not a copy. */
  async onEufyMap(info: { map?: VacuumMapSnapshot }): Promise<void> {
    if (!info?.map) return;
    const { snapshot, changed } = holdMap(this.heldMap, info.map);
    this.heldMap = snapshot;
    if (changed) {
      this.mapChangedMs = Date.now();
      this.rememberMap(snapshot, this.mapChangedMs);
      this.rememberRooms(snapshot);
      // Drawn once per CHANGED map: a cleaning robot announces on every report, and redrawing the whole
      // plane each time bought nothing but the same word in the line below.
      this.mapDrawable = Boolean(snapshot.plane && drawMap(snapshot));
    }
    const line = describeMap(info.map, snapshot, this.mapDrawable);
    if (line !== this.lastMapLine) {
      this.lastMapLine = line;
      this.log(line);
    }
  }

  /** Whether the held map draws — worked out when it changes, see {@link onEufyMap}. */
  private mapDrawable = false;

  /** The map version last written to the store, so a map that did not change is not written again. */
  private rememberedMapVersion?: string;

  /** Keep the drawn map in the device store when it is a different map or revision from the one kept. */
  private rememberMap(snapshot: VacuumMapSnapshot, changedMs: number): void {
    const version = mapVersion(snapshot);
    if (!version || version === (this.rememberedMapVersion ??= this.rememberedMap?.version)) return;
    const map = drawMap(snapshot);
    if (!map) return;
    this.rememberedMapVersion = version;
    const kept: RememberedMap = { map, version, changedMs };
    void this.setStoreValue(MAP_STORE, kept).catch((err: unknown) => this.log('could not remember the map', err));
  }

  /** The robot's last drawn map as the device store keeps it — `undefined` before one was drawn. */
  get rememberedMap(): RememberedMap | undefined {
    return rememberedMapOf(this.getStoreValue(MAP_STORE));
  }

  /** The last map line logged, so a robot repeating its map while it works is not logged each time. */
  private lastMapLine?: string;

  /** The id of the live map, where the robot takes a zone to clean on it. */
  get zoneMap(): number | undefined {
    if (!this.heldMap?.plane || !this.boundMember('vacuum_clean', 'cleanZones').fn) return undefined;
    return this.heldMap.mapId ?? this.heldMap.plane.mapId;
  }

  /** Clean the area inside four corners, in the centimetres of the map `drawnOn` they were drawn on. */
  async cleanZone(corners: unknown, drawnOn: unknown): Promise<void> {
    const mapId = this.zoneMap;
    if (mapId === undefined || drawnOn !== mapId) throw new Error('The map changed. Draw the zone again.');
    const zone = zoneOf(corners);
    if (!zone) throw new Error('That is not a zone. Draw it again.');
    this.log(`clean a zone of map ${mapId}`);
    await this.callBound('vacuum_clean', 'cleanZones', [mapId, [zone]]);
  }

  /** The kinds of raw map-stream frame already logged — see lib/vacuum-map.ts `describeMapFrame`. */
  private mapFramesSeen?: Set<string>;

  /** How many kinds of raw map-stream frame this robot has sent since the app started. */
  get mapFrameKinds(): number {
    return this.mapFramesSeen?.size ?? 0;
  }

  /**
   * A raw frame arrived on this robot's map stream. Logged once per kind, because the SDK's decode
   * skips some frames without a word and a robot showing no map otherwise says nothing about why.
   */
  async onEufyMapFrame(info: { frame?: MapStreamFrame }): Promise<void> {
    if (!info?.frame) return;
    const { key, line } = describeMapFrame(info.frame);
    this.mapFramesSeen ??= new Set();
    if (this.mapFramesSeen.has(key)) return;
    this.mapFramesSeen.add(key);
    this.log(line);
  }

  /** The `biz/…/res` protocols already logged — once each per process, see {@link onEufyBizMessage}. */
  private bizProtocolsLogged?: Set<string>;

  /**
   * A raw message arrived on this robot's `biz/…/res` topic. The first of each protocol is logged — see
   * lib/vacuum-map.ts `describeBizMessage` — because the SDK reads only protocol-41 messages carrying
   * all six frame fields as map frames and drops the rest silently, so a robot that sends no map frame
   * would otherwise not say whether it sends nothing, other kinds of message, or frames the SDK does not
   * read.
   */
  async onEufyBizMessage(message: { raw?: unknown }): Promise<void> {
    const { key, line } = describeBizMessage(message?.raw);
    this.bizProtocolsLogged ??= new Set();
    if (this.bizProtocolsLogged.has(key)) return;
    this.bizProtocolsLogged.add(key);
    this.log(line);
  }

  /** The robot's map as last announced, and when what it draws last changed — `undefined` before any. */
  get robotMap(): { snapshot: VacuumMapSnapshot; changedMs: number } | undefined {
    return this.heldMap && this.mapChangedMs !== undefined
      ? { snapshot: this.heldMap, changedMs: this.mapChangedMs }
      : undefined;
  }

  /** The SDK re-resolved this device and it gained capabilities. */
  async onEufyCapabilities(info: { gained?: readonly string[] }): Promise<void> {
    this.log('capabilities widened:', info?.gained?.join(', '));
    await this.reconcileCapabilities();
    await this.refresh();
  }

  async onEufyState(): Promise<void> {
    // At once rather than on the next refresh: an alarm follows this, and not every change raises an event.
    const mode = this.bindings.get(GUARD_MODE_ID);
    if (mode && !this.preparing) await this.publishRead(GUARD_MODE_ID, mode);
    await this.updateAvailability();
  }

  /**
   * A write this device acknowledged on the wire but never showed applied within the SDK's readback
   * window. Logged, because the write itself already resolved and nothing else says it did not take,
   * and its {@link WriteHold} released: the device has answered, so what it reads is what the tile shows.
   */
  async onEufyUnconfirmed(info: {
    property?: string;
    expected?: unknown;
    observed?: unknown;
    timeoutMs?: number;
  }): Promise<void> {
    const after = info?.timeoutMs === undefined ? '' : ` within ${Math.round(info.timeoutMs / 1000)}s`;
    const reads = info?.observed === undefined ? 'reported nothing' : `still reads ${String(info.observed)}`;
    this.log(
      `write ${info?.property} = ${String(info?.expected)} was not confirmed${after}: the device ${reads}`,
    );
    for (const [id, binding] of this.bindings) {
      if (binding.property === info?.property) this.writeHold.release(id);
    }
    await this.refresh();
  }

  async onEufyAvailability(): Promise<void> {
    await this.updateAvailability();
  }

  /**
   * The newest moment this device has been known alive, over the life of this process.
   *
   * Remembered rather than re-read because the SDK's stamp goes backwards — {@link everAlive} has the
   * mechanism and why keeping the newest is sound. In memory only: a restarted app knows only what the
   * cloud says, which is where this started anyway, and the device's first realtime report corrects it.
   */
  private aliveMs?: number;

  /**
   * When this device last sent a detection, in this process.
   *
   * A detection is the device reporting: motion, a person or a doorbell press originates on the
   * camera and reaches the cloud only because the camera is up. It is proof of life the SDK's
   * `lastSeenMs` does not carry, because that stamp follows the cloud params and a pushed event moves
   * none of them — so a battery camera whose settings nobody touches reads as silent for days while it
   * keeps reporting detections, and is called unreachable once the stamp ages past its budget.
   */
  protected detectedMs?: number;

  /** {@link detectedMs}, for a reader outside the device: when it last reported a detection here. */
  get lastDetectionMs(): number | undefined {
    return this.detectedMs;
  }

  /**
   * Apply this app's silence threshold.
   *
   * The SDK deliberately reports no `online` boolean, because the right threshold differs per device.
   * lib/availability.js owns that opinion; this only applies it.
   *
   * A station — and a standalone camera, which is its own station — gets a second look before the
   * threshold decides. Its `lastSeenMs` is the newest stamp across params that barely move, so a HomeBase
   * nobody has reconfigured this week, or a mains indoor cam, reads as silent however healthy it is;
   * {@link stationEvidence} answers with the proof that does not depend on those params. See lib/station-liveness.ts.
   * Every device also counts its own last detection, {@link detectedMs}, for the same reason.
   *
   * What the threshold is applied to is {@link aliveMs} rather than the stamp of the moment, because
   * the SDK's stamp is not monotone and a device with a static cloud record flaps across the threshold
   * at the poll interval otherwise. See {@link everAlive}.
   */
  async updateAvailability(): Promise<void> {
    // Availability is `connect()`'s to announce while it is still building the surface. Without this
    // the SDK's own state and availability pushes — which arrive throughout startup — publish a device
    // whose capabilities are still landing. See {@link preparing}.
    if (this.preparing) return;
    const eufy = this.eufyApp.client;
    if (!eufy || !this.dev) return;

    let state: ReturnType<EufyMega['deviceState']> | undefined;
    try {
      state = eufy.deviceState(this.sn);
    } catch {
      return; // no state yet — say nothing rather than guess
    }

    const now = Date.now();
    const proof = answersForItself(this.sn, this.dev.codec, state?.stationSn) ? this.stationEvidence() : undefined;
    const lastSeenMs = state?.lastSeenMs;
    this.aliveMs = everAlive(this.aliveMs, now, lastSeenMs, proof?.ms, this.detectedMs);
    const { reachable, silentMs } = reachability(this.dev.codec, this.aliveMs, now);
    if (reachable) {
      await this.markSeen(now);
      if (!this.getAvailable()) {
        // Logged only on the transition, so a device that is simply fine says nothing. Worth saying at
        // all because "why is my HomeBase unavailable" is unanswerable from the outside otherwise.
        this.log('reachable again', proof ? `— ${PROOF_WORDING[proof.source]}` : '');
        await this.setAvailable().catch((err: unknown) => this.error(err));
      }
      return;
    }
    if (this.getAvailable()) {
      const reason = silenceReason(silentMs ?? 0);
      this.log('unreachable —', reason);
      await this.setUnavailable(reason).catch((err: unknown) => this.error(err));
    }
  }

  /**
   * Pass a fresh proof of life on to Homey's own `lastSeenAt`, so its app does not show "This device
   * hasn't been seen for a while" on a device this app knows is up. See {@link SEEN_INTERVAL_MS}.
   *
   * `setLastSeenAt` exists from Homey v12.6.1 and is not in the SDK types this repo builds against, so it
   * is looked up rather than called: on an older Homey there is no banner to prevent either.
   */
  private async markSeen(now: number): Promise<void> {
    if (!shouldMarkSeen(this.aliveMs, this.markedSeenMs, now)) return;
    const setLastSeenAt = (this as unknown as { setLastSeenAt?: () => Promise<void> }).setLastSeenAt;
    if (typeof setLastSeenAt !== 'function') return;
    this.markedSeenMs = now;
    await setLastSeenAt.call(this).catch((err: unknown) => this.error('setLastSeenAt', err));
  }

  /** When Homey was last told this device was seen, in this process. */
  private markedSeenMs?: number;

  /**
   * Gather the liveness proof for THIS station that its own cloud params cannot supply.
   *
   * Reads the SDK's open sessions and the state of every other serial this app has paired, both
   * synchronously off caches the SDK already holds — no fetch, because this runs on every refresh tick
   * for every station. Anything that throws is dropped rather than propagated: proof that cannot be
   * read is simply proof this station does not have, and the device's own stamp still decides.
   *
   * Each covered device is handed over with its last detection ({@link lastDetectionMs}) beside its
   * cloud stamp, because the stamp does not move for one — see `stationProof()`.
   */
  private stationEvidence(): StationProof | undefined {
    const eufy = this.eufyApp.client;
    if (!eufy) return undefined;

    let sessions: ReadonlyMap<string, SessionLike> | undefined;
    try {
      sessions = eufy.getP2pSessions();
    } catch {
      sessions = undefined;
    }

    const covered: CoveredDevice[] = [];
    for (const [sn, device] of this.eufyApp.registry.devices) {
      if (sn === this.sn) continue;
      try {
        const state = eufy.deviceState(sn);
        const detectedMs = (device as { lastDetectionMs?: number }).lastDetectionMs;
        covered.push({ sn, stationSn: state?.stationSn, lastSeenMs: state?.lastSeenMs, detectedMs });
      } catch {
        // A serial the SDK cannot resolve vouches for nothing.
      }
    }

    let online: string | undefined;
    try {
      online = this.dev?.thingValue('device_is_online');
    } catch {
      online = undefined;
    }

    return stationProof(this.sn, sessions, covered, Date.now(), online);
  }

  /**
   * Holds detection alarms true for a while — see lib/detection.ts.
   *
   * Built lazily so a device with no detections never makes one, and so it reads `has` against the
   * capabilities the device has RIGHT NOW: they widen when the SDK re-resolves, and a latch built at
   * connect time would keep refusing a capability that has since been added.
   */
  private get latch(): AlarmLatch {
    return (this.alarmLatch ??= new AlarmLatch({
      set: async (id, value) => {
        await this.setCapabilityValue(id, value);
      },
      has: (id) => this.hasCapability(id),
      clearSeconds: () => clearSecondsFrom(this.getSetting(DETECTION_CLEAR_SETTING) ?? DEFAULT_CLEAR_SECONDS),
      error: (...args) => this.error(...args),
    }));
  }

  private alarmLatch?: AlarmLatch;

  /**
   * Put every detection alarm down at startup.
   *
   * Homey PERSISTS capability values, and the timer that would have cleared one does not survive a
   * restart — so an app that stopped between a detection and its clear comes back with a camera
   * permanently reporting a person, and nothing will ever set it false. A capability added since the
   * last detection has no value at all, and only an event writes one. A detection is by definition
   * about the recent past, so on connect the honest value of both is off. See `detectionsToReset`.
   */
  protected async resetDetections(): Promise<void> {
    for (const id of detectionsToReset((id) => this.hasCapability(id), (id) => this.getCapabilityValue(id))) {
      await this.setCapabilityValue(id, false).catch((err: unknown) => this.error(`reset ${id}`, err));
    }
  }

  override async onDeleted(): Promise<void> {
    this.homey.clearTimeout(this.alarmTimer);
    this.alarmLatch?.dispose();
    this.eufyApp.registry.unregister(this.sn);
  }

  override async onUninit(): Promise<void> {
    this.homey.clearTimeout(this.alarmTimer);
    this.alarmLatch?.dispose();
    this.eufyApp.registry.unregister(this.sn);
  }
}

export default EufyDeviceBase;
