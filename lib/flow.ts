/**
 * The Flow surface: one device trigger per SDK semantic event, and one device action per SDK method.
 *
 * Triggers get a generic "any detection" card alongside the specific ones, carrying the detection
 * type as a token — the Reolink idea, and the thing that keeps a detection class the SDK adds later
 * usable in Flows without an app release.
 *
 * Both halves are derived from the SDK's own capability modules, so this file supplies only what the
 * SDK cannot: the English a person reads on the card. The two halves differ in what a missing line of
 * copy means. An event with no title still gets a card, because an event that cannot reach a Flow is
 * lost the moment it fires. A method with no title gets NO card, because a control the app has not
 * yet described is one nobody is waiting for, and an auto-generated name on a button that commands
 * real hardware is worse than no button.
 */
import { CAPABILITY_MODULES, LockPushEvent } from '@mega-yfue/eufy-sdk';
import { TILE_CAPABILITIES, type Tile } from './routing.js';
import {
  borrowedProperties,
  NUMERIC_KINDS,
  ownedProperties,
  CUSTOM_PREFIX,
  LOOKUPS,
  PTZ_CAPABILITY,
  STANDALONE_CAPABILITY,
  STANDARD,
  TILE_UNITS,
  customIdFor,
  deviceDomainFor,
  eventsOf,
  hasWriteRoute,
  isOfferedOnTile,
  isTileHidden,
  isUnexposed,
  isWithheld,
  memberOf,
  schemaNarrowsWrite,
  schemaSetterValues,
  withArgDomains,
  shapeOf,
  writeOnlyMembers,
} from './capability-map.js';
import { enumLabel, titleForCapability } from './titles.js';
import { detectionMarkerFor, presentedDetection } from './detection.js';
import { MAX_WAIT_SECONDS, MIN_WAIT_SECONDS } from './event-image.js';

/** `personDetected` → `person_detected` — an SDK name as a Homey identifier. */
function snake(name: string): string {
  return name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
}

/**
 * Homey Flow card id for a semantic event on one tile.
 *
 * The tile is part of the id because Homey requires Flow card ids to be unique across the WHOLE app,
 * not per driver — and most of these events are emitted by several tiles (a battery alert comes from
 * cameras, locks, keypads and sensors alike). Namespacing by tile is what lets each driver declare
 * only the cards its devices can fire.
 *
 * The event is the one it is PRESENTED as, so a detection the app folds into another lands on that
 * one's card rather than getting a second. Resolving it here rather than at each call site is what
 * keeps the generator and the runtime on the same id by construction: one writes the card, the other
 * fires it, and neither can pick a name the other did not.
 */
export function triggerIdFor(tile: string, event: string): string {
  return `eufy_${tile}_${snake(presentedDetection(event))}`;
}

/** The generic card every detection also fires, with the kind of detection as a token. */
export function anyDetectionIdFor(tile: string): string {
  return `eufy_${tile}_any_detection`;
}

/**
 * Titles for each semantic event, as a Flow card reads them: "When ...".
 *
 * Hand-written because it is copy, not protocol. An event with no entry here still gets a card — the
 * generator falls back to a humanised form of its name — but it reads worse, so a new SDK event
 * should gain a line.
 */
export const EVENT_TITLES: Readonly<Record<string, string>> = {
  motion: 'Motion was detected',
  personDetected: 'A person was detected',
  strangerDetected: 'An unrecognised person was detected',
  petDetection: 'A pet was detected',
  vehicleDetected: 'A vehicle was detected',
  soundDetected: 'A sound was detected',
  cryingDetected: 'Crying was detected',
  doorbellPress: 'The doorbell was pressed',
  packageDelivered: 'A package was delivered',
  packageTaken: 'A package was taken',
  packageStranded: 'A package is still waiting',
  contactState: 'The contact opened or closed',
  lockState: 'The lock was locked or unlocked',
  lockAlarm: 'The lock raised an alarm',
  armingModeChanged: 'The guard mode changed',
  alarm: 'The alarm turned on',
  batteryLevel: 'The battery level changed',
  batteryAlert: 'The battery is low',
  cameraEnabledChanged: 'The camera was turned on or off',
};

/**
 * Which events count as a detection, and so also fire {@link ANY_DETECTION_TRIGGER}.
 *
 * State changes (a lock turning, a battery reading, guard mode) are deliberately excluded: "something
 * was detected" should mean the camera saw something, not that a number moved.
 *
 * Listed by the SDK's own name, including one the app presents as another: `dogDetected` has no card
 * of its own but is still a detection, and the generic card reports it under the name it is shown as.
 */
export const DETECTION_EVENTS: readonly string[] = [
  'motion',
  'personDetected',
  'strangerDetected',
  'petDetection',
  'vehicleDetected',
  'dogDetected',
  'soundDetected',
  'cryingDetected',
  'doorbellPress',
  'packageDelivered',
  'packageTaken',
  'packageStranded',
];

/** Whether an event should also fire the generic detection card. */
export function isDetection(event: string): boolean {
  return DETECTION_EVENTS.includes(event);
}

/** `packageDelivered` → `Package delivered`, for an event with no hand-written title. */
export function humanise(event: string): string {
  const spaced = event.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

/** The card title for an event, preferring the hand-written one. */
export function titleFor(event: string): string {
  return EVENT_TITLES[event] ?? humanise(event);
}

// ── which events get a card ──

/**
 * The events a tile declares a per-event trigger card for — the SDK events its capabilities emit.
 *
 * The single source of truth for BOTH halves of the event surface: the generator writes exactly these
 * cards, and the runtime fires exactly these events (see {@link hasTriggerCard}). Ordered for a stable
 * generated diff.
 */
export function cardEventsForTile(tile: Tile): string[] {
  const events = new Set<string>();
  for (const capability of TILE_CAPABILITIES[tile] ?? [])
    for (const e of eventsOf(capability)) events.add(presentedDetection(e));
  return [...events].sort();
}

interface TileTriggerCards {
  events: ReadonlySet<string>;
  anyDetection: boolean;
}

const tileTriggerCards = new Map<Tile, TileTriggerCards>();

/**
 * The trigger cards a tile has, memoised — the module tables do not change at runtime. The generic card is
 * narrowed by the `alarm_motion` a motion event installs, so a tile without one has none: a video lock's
 * bell has its own card.
 */
function triggerCardsFor(tile: Tile): TileTriggerCards {
  let cached = tileTriggerCards.get(tile);
  if (!cached) {
    const events = cardEventsForTile(tile);
    cached = { events: new Set(events), anyDetection: events.includes('motion') };
    tileTriggerCards.set(tile, cached);
  }
  return cached;
}

/**
 * Whether a per-event trigger card was generated for this event on this tile.
 *
 * The guard the runtime fires behind. The SDK emits generic events too — `propertyChanged`, and a
 * light's `smartLightState` — that have no card by design; firing one throws "Invalid Flow Card ID",
 * which on a property that moves often is a steady stream of log noise for a card nobody declared.
 */
export function hasTriggerCard(tile: Tile, event: string): boolean {
  return triggerCardsFor(tile).events.has(presentedDetection(event));
}

/**
 * Whether an event's own card fires for this occurrence of it.
 *
 * `alarm` carries the whole alarm lifecycle in its `phase`, and its card reads "The alarm turned on",
 * so it fires only for `triggered` — not for the countdown (`delayed`) or the stop (`stopped`).
 * `batteryAlert` is one event for three states (`low`, `hot`, `full`), and its card reads "The battery
 * is low", so it fires only for `low`. `lockState` also carries a lock's warnings, which have a card of
 * their own ({@link lockWarningOf}); its card fires only when the event says which way the bolt went.
 * Every other event's card fires on every occurrence.
 */
export function eventCardFires(event: string, payload: unknown): boolean {
  if (event === 'lockState') return typeof (payload as { locked?: unknown } | undefined)?.locked === 'boolean';
  if (event === 'batteryAlert') return (payload as { state?: unknown } | undefined)?.state === 'low';
  if (event !== 'alarm') return true;
  return (payload as { phase?: unknown } | undefined)?.phase === 'triggered';
}

/** The warning a `lockState` event carries, as its `lock_warning` locale key, or `undefined` for none. */
export function lockWarningOf(payload: unknown): string | undefined {
  const type = (payload as { eventType?: unknown } | undefined)?.eventType;
  if (typeof type !== 'number' || type < LockPushEvent.LOW_POWER || type > LockPushEvent.DOOR_STATE_ERROR) return undefined;
  return LockPushEvent[type]?.toLowerCase();
}

/** Whether the generic "any detection" card exists for this tile — see {@link anyDetectionIdFor}. */
export function hasAnyDetectionCard(tile: Tile): boolean {
  return triggerCardsFor(tile).anyDetection;
}

// ── actions ──

/**
 * Homey Flow card id for a callable action on one tile.
 *
 * Namespaced by tile for the same reason a trigger is: ids are unique app-wide, and a camera and a
 * station both offer `trigger`. The SDK capability is deliberately NOT part of the id — the card
 * a user picks says what it does, not which protocol module it came from — so {@link offeredActions}
 * refuses to build a tile where two capabilities would claim the same one.
 */
export function actionIdFor(tile: string, method: string): string {
  return `eufy_${tile}_${snake(method)}`;
}

/**
 * Homey Flow card id for a question this app answers about itself, on one tile.
 *
 * The condition twin of {@link actionIdFor}, and namespaced for the same reason. Separate from the
 * capability-derived condition ids (`eufy_camera_audio_speaker_is`), which are built from the
 * capability they read — these have no capability behind them at all. See {@link CLIENT_CONDITIONS}.
 */
export function conditionIdFor(tile: string, question: string): string {
  return `eufy_${tile}_${snake(question)}`;
}

/** One action card: the SDK method behind it, and the copy in front of it. */
export interface OfferedAction {
  /** The SDK capability the method is installed on (`vacuum_clean`). */
  capability: string;
  /** The method's name on the bound capability object (`startCleaning`). */
  method: string;
  /** The Flow card id. */
  id: string;
  title: string;
  /**
   * The card's sentence form, with `[[arg]]` where each argument goes.
   *
   * Homey's `verified` level requires one on any card that takes an argument, and it is the right
   * requirement: a Flow reads as a sentence, and "Sound the alarm" followed by a bare number field
   * says less than "Sound the alarm for 30 seconds".
   */
  titleFormatted?: string;
  /** The card's own arguments, in the order the method takes them. Empty for a plain button. */
  args: FlowArg[];
  /**
   * The name of a REPEAT-COUNT argument, if the card has one.
   *
   * A stepped action — the SDK's pan/tilt verbs each move exactly one step — carries a `steps` number
   * the caller sets, and the runtime calls the one-step method that many times. The count is NOT an
   * SDK method argument (the method takes none); it is a repetition the app applies, which is why it
   * is named here rather than positioned into the call. See {@link EufyDeviceBase.runAction}.
   */
  repeat?: string;
  /** The name of a DURATION argument the app times itself, if the card has one — see {@link ActionCopy.timed}. */
  timed?: string;
  /**
   * The name of a RAW-VALUE argument the app supplies, if the card has one.
   *
   * For a method that takes one value the SDK deliberately does not PUBLISH — so `resolveAction` cannot
   * position it and `runAction` refuses. `smart_light.setEffect(lightId)` is the case: its id names an
   * entry in a runtime catalog with no static domain, so the SDK offers no argument spec (which is what
   * keeps it off any auto-generated surface), and the app renders its own control and passes the value
   * straight to the method. See {@link EufyDeviceBase.runRawArg}.
   */
  rawArg?: string;
  /**
   * The {@link rawArg} is a Homey AUTOCOMPLETE filled from this catalog at runtime.
   *
   * The driver registers an autocomplete listener for it (see driver-base), so the user picks an entry
   * by name from the live eufy catalog rather than typing an opaque id. The chosen entry arrives at the
   * run listener as an object whose `id` is the value the method takes.
   */
  autocomplete?: AutocompleteSource;
  /**
   * Every argument of a pick that takes more than one entry, in order — {@link rawArg} first.
   *
   * See {@link CatalogPick.slots}. Absent for a pick of one, whose single value is {@link rawArg}.
   */
  rawArgs?: string[];
  hint?: string;
  /** The SDK arguments of an {@link ARGUMENT_ACTIONS} card, from the values the card was set to. */
  call?: (values: Readonly<Record<string, unknown>>) => unknown[];
  /**
   * A further narrowing of the card's DEVICE argument, on top of the driver it belongs to.
   *
   * Present where the capability behind the card is not something every device in the tile has — see
   * {@link CAPABILITY_CARD_FILTER}. Absent means the card is offered on every device in the tile,
   * which is Homey's own default.
   */
  filter?: string;
}

/** One Homey Flow-card argument, as it is written into `driver.flow.compose.json`. */
export interface FlowArg {
  name: string;
  type: 'number' | 'dropdown' | 'checkbox' | 'text' | 'autocomplete' | 'date' | 'time' | 'multiselect';
  title: { en: string };
  /** `false` for an argument the card runs without. Homey's default is required. */
  required?: boolean;
  min?: number;
  max?: number;
  step?: number;
  values?: { id: string; label: { en: string } }[];
  /** A `multiselect`'s options, which Homey titles rather than labels, and the word it joins the picked ones with. */
  options?: { id: string; title: { en: string } }[];
  conjunction?: 'and' | 'or';
}

/** What the SDK states about one argument, as far as rendering a control for it needs. */
interface ArgSpec {
  name: string;
  kind?: string;
  optional?: boolean;
  min?: number;
  max?: number;
  step?: number;
  values?: readonly (string | number)[];
  labels?: Readonly<Record<string, string>>;
  /** `false` renders an optional field — see {@link FlowArg.required}. */
  required?: false;
}

/**
 * Argument labels, where the argument's own name does not read as one.
 *
 * A FALLBACK, unlike {@link ACTION_TITLES}: the card is already gated by having a title, and an
 * unlabelled argument on an otherwise-named card is a wording problem, not a control nobody vetted.
 * Keyed `<capability>.<method>.<arg>`.
 */
const ACTION_ARG_TITLES: Readonly<Record<string, string>> = {
  'siren.trigger.types': 'Alarm',
  'locate.locate.on': 'Beep (uncheck to stop)',
  'vacuum_clean.setCleanParam.cleanType': 'Cleaning type',
  'vacuum_clean.setCleanParam.cleanExtent': 'Cleaning intensity',
  'vacuum_clean.setCleanParam.mopLevel': 'Water level',
};

/**
 * Option labels, where the SDK's value name is not what the vendor app calls that value.
 *
 * A FALLBACK behind the SDK's own `labels`, ahead of {@link humanise}. Keyed `<capability>.<domain>`,
 * where the domain is the property name, which a setter argument spells the same way. `narrow` is the
 * denser path the vendor app labels "Deep" ("Diep"), beside "Quick".
 */
const VALUE_LABELS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  'vacuum_clean.cleanExtent': { narrow: 'Deep' },
};

/** The dropdown label for one value of a domain: the hand-written one, else the name made readable. */
function valueLabel(capability: string, domain: string, value: string): string {
  return VALUE_LABELS[`${capability}.${domain}`]?.[value] ?? humanise(value);
}

/**
 * Render one published argument as a Homey Flow argument.
 *
 * Driven by the SDK's `kind` vocabulary, which is deliberately OPEN — a kind this version does not
 * model has to degrade to a text field rather than fail to build, the same fallback the SDK asks every
 * caller to write.
 */
function flowArgFor(capability: string, key: string, arg: ArgSpec): FlowArg {
  const title = { en: ACTION_ARG_TITLES[key] ?? humanise(arg.name) };
  if (arg.values?.length) {
    return {
      name: arg.name,
      type: 'dropdown',
      title,
      ...(arg.required === false ? { required: false } : {}),
      values: arg.values.map((v) => ({ id: String(v), label: { en: arg.labels?.[String(v)] ?? valueLabel(capability, arg.name, String(v)) } })),
    };
  }
  if (arg.kind === 'boolean') return { name: arg.name, type: 'checkbox', title };
  if (NUMERIC_KINDS.has(arg.kind ?? '')) {
    const range = arg.kind === 'percent' ? { min: 0, max: 100, step: 1 } : {};
    return {
      name: arg.name,
      type: 'number',
      title,
      ...range,
      ...(arg.min === undefined ? {} : { min: arg.min }),
      ...(arg.max === undefined ? {} : { max: arg.max }),
      ...(arg.step === undefined ? {} : { step: arg.step }),
    };
  }
  return { name: arg.name, type: 'text', title };
}

/**
 * A card whose ONE argument names an entry in a list that exists only at runtime.
 *
 * Three of these now, and they are the same shape for the same reason: the SDK's method takes an id, the
 * ids come from somewhere no manifest can describe at build time, and a person should be choosing by
 * name rather than typing a number. What differs is only WHERE the list comes from, which is what
 * {@link source} names — so a third one is a line in this file rather than another code path.
 */
export interface CatalogPick {
  /** The Flow argument's name — what `titleFormatted` places, and what the offered action's `rawArg` is. */
  arg: string;
  /** Its label in the Flow editor. */
  title: string;
  /** The catalog it is filled from. */
  source: AutocompleteSource;
  /**
   * How many entries the card takes, when more than one: the first is required and the rest are
   * optional, each its own autocomplete named {@link arg} with its position appended (`room2`, …).
   */
  slots?: number;
}

/**
 * The gallery of light effects, fetched from eufy per ACCOUNT.
 *
 * One list for the whole app, so the driver fills it from `EufyApp.lightEffectChoices` without caring
 * which light the card is pointed at.
 */
const LIGHT_EFFECT_PICK: CatalogPick = { arg: 'effect', title: 'Effect', source: 'lightEffects' };

/**
 * The cleaning scenes a robot has saved, read off the DEVICE.
 *
 * Unlike the light gallery this is per device — the robot reports its own scene list, with its own
 * names and ids, so the list has to be asked of the device the card is pointed at. That is why the
 * driver's autocomplete listener takes the card's `device` rather than going to the app.
 */
const VACUUM_SCENE_PICK: CatalogPick = { arg: 'scene', title: 'Scene', source: 'vacuumScenes' };

/**
 * The rooms on a robot's map, read off the DEVICE.
 *
 * Per device like the scenes, from the room list the robot sends on its map stream. Three slots, so
 * one card cleans up to three rooms in one run; a Homey autocomplete picks one entry, and two cards in a
 * row would each start a clean of their own.
 */
const VACUUM_ROOM_PICK: CatalogPick = { arg: 'room', title: 'Room', source: 'vacuumRooms', slots: 3 };

/**
 * The quick responses a doorbell holds, asked of the DEVICE.
 *
 * Per device like the cleaning scenes, but FETCHED rather than read off a report: the doorbell answers
 * its list over P2P on request, the vendor's shipped replies and the ones recorded in the eufy app
 * alike. The driver asks the card's device, which caches the answer — see
 * `EufyDeviceBase.quickResponseChoices`.
 */
const QUICK_RESPONSE_PICK: CatalogPick = { arg: 'response', title: 'Voice response', source: 'quickResponses' };

/**
 * A narrowing a capability's cards put on their own device argument, beyond the driver they belong to.
 *
 * Homey declares a Flow card statically per DRIVER, so every device in a tile is offered every card
 * the tile declares — and the camera and doorbell tiles each hold devices that move and devices that
 * do not. The device argument can be narrowed by CAPABILITY and by nothing else, which is why the
 * marker capabilities exist; this is the table that points a card at one. Keyed by the SDK capability,
 * because the question is always "does this device have the thing the card drives", and the answer is
 * the same for every card the capability contributes. A `<capability>.<method>` key narrows one action.
 *
 * The value is a Homey device filter, written into the generated compose file as `$filter` and merged
 * with the driver's own by Homey Compose. See {@link PTZ_CAPABILITY}.
 */
const CAPABILITY_CARD_FILTER: Readonly<Record<string, string>> = {
  ptz: `capabilities=${PTZ_CAPABILITY}`,
  // Only a standalone siren reports `alarm_generic`; the entry and motion sensors beside it have no alarm to stop.
  'sensor.siren': 'capabilities=alarm_generic',
  // See CARD_MARKERS in lib/capability-map.ts for what installs these.
  // A Doorbell Chime 2 (T8026) sits beside the HomeBases and has no alarm command.
  'station.siren': 'capabilities=eufy_station_alarm',
  'vacuum_dock.emptyDust': 'capabilities=eufy_dust_dock',
  'vacuum_dock.washMops': 'capabilities=eufy_mop_dock',
  'vacuum_dock.dryMops': 'capabilities=eufy_mop_dock',
  'vacuum_clean.startWashingMops': 'capabilities=eufy_mop_dock',
  'vacuum_clean.stopWashingMops': 'capabilities=eufy_mop_dock',
  'vacuum_clean.stopSmartFollow': 'capabilities=eufy_smart_follow',
};

/** Devices that carry a guard mode of their own. */
const GUARD_MODE_FILTER = `capabilities=${customIdFor('arming', 'armingMode')}`;

/**
 * The narrowing a DETECTION trigger card puts on its own device argument.
 *
 * The same mechanism {@link CAPABILITY_CARD_FILTER} applies to actions, on the other half of the
 * surface and for the same reason: a tile declares one card per detection its capabilities can emit,
 * and the devices in that tile do not all emit all of them. An entry sensor and a motion sensor share
 * the `sensor` tile, so today the entry sensor is offered "A vehicle was detected"; a camera that
 * never binds `person_detection` is offered "A person was detected". A card a device cannot fire is a
 * promise the app cannot keep, which is the same objection the PTZ filter exists to answer.
 *
 * The marker is the detection's OWN capability, which the reconcile installs from the events the SDK
 * says this unit emits — see `alarmIdsForEvents` in lib/detection.ts. So the filter tracks whatever
 * the SDK describes: it narrows no further than the SDK's evidence does, and it narrows exactly as far
 * as the SDK's evidence gets better.
 *
 * The generic "any detection" card is filtered on `alarm_motion` rather than on a detection of its
 * own, because it stands for all of them; `test/flow.test.ts` proves every tile that declares one also
 * declares the `motion` card that installs it, so the catch-all is never filtered off a device that
 * has detections to catch.
 */
export function detectionCardFilter(event: string): string | undefined {
  const marker = detectionMarkerFor(event);
  return marker ? `capabilities=${marker}` : undefined;
}

/** The narrowing of an event card that only some of a tile's devices can fire, as `<tile>.<event>`. */
const EVENT_CARD_FILTER: Readonly<Record<string, string>> = {
  'doorbell.alarm': GUARD_MODE_FILTER,
  'doorbell.armingModeChanged': GUARD_MODE_FILTER,
};

/** The narrowing an event's card puts on its device argument on one tile. */
export function eventCardFilter(tile: Tile, event: string): string | undefined {
  return EVENT_CARD_FILTER[`${tile}.${event}`] ?? detectionCardFilter(event);
}

/** The narrowing the generic "any detection" card puts on its device argument. */
export const ANY_DETECTION_FILTER = 'capabilities=alarm_motion';

/**
 * The SDK methods this app offers as Flow cards of its own, and what each is called.
 *
 * Keyed `<capability>.<method>`, and it is a GATE, not a fallback: an SDK method with no line here
 * gets no card. That is what keeps the surface to controls whose wire the SDK has confirmed and whose
 * behaviour has been read — every entry below is a `method()` member; its `writeOnly`/`unverified`
 * siblings (`startSpotClean`, `startCruise`, …) are not method members and can never reach here at all.
 *
 * Only NO-ARGUMENT actions belong here. A card is rendered as a plain button, and
 * `resolveAction` refuses anything whose published spec takes an argument — so an action that grows
 * one falls off the surface rather than being called wrong.
 *
 * **A verb Homey's own capability already offers does not belong here either.** `vacuumcleaner_state`
 * brings `clean`, `dock` and `stop` cards with it, translated into thirteen languages and highlighted
 * in the Flow editor, and `VACUUM_STATE_COMMANDS` routes those to the same three SDK verbs. Adding
 * ours beside them would put two identically-named cards in front of the user. `resumeCleaning` is
 * here because Homey has no equivalent: without it a paused robot can only be started afresh.
 */
export const ACTION_TITLES: Readonly<Record<string, ActionCopy>> = {
  // Pan and tilt. The SDK's verbs each move exactly ONE step, so the card takes a step COUNT and the
  // runtime repeats the one-step call that many times (see `stepped`). `ptz.rotate(direction, zoom)`
  // drives the same wire with the direction as an argument and a step-SIZE zoom; it is deliberately
  // not offered beside these — it would be a fifth card doing what four already do. `rotate360` is
  // the exception to the one-step rule: a single call pans a full circle (confirmed on a T8410), so
  // its card is a plain button with no count.
  'ptz.left': { title: 'Pan left', titleFormatted: 'Pan left [[steps]] step(s)', stepped: true },
  'ptz.right': { title: 'Pan right', titleFormatted: 'Pan right [[steps]] step(s)', stepped: true },
  'ptz.up': { title: 'Tilt up', titleFormatted: 'Tilt up [[steps]] step(s)', stepped: true },
  'ptz.down': { title: 'Tilt down', titleFormatted: 'Tilt down [[steps]] step(s)', stepped: true },
  'ptz.rotate360': { title: 'Turn 360 (Room scan)' },
  'siren.trigger': {
    title: 'Sound the alarm',
    titleFormatted: 'Sound the alarm: [[types]] for [[seconds]] seconds',
    timed: true,
    // A HomeBase has one siren, so there is nothing to choose — see `alarmTypes` in lib/capability-map.
    station: { titleFormatted: 'Sound the alarm for [[seconds]] seconds', omit: 'types' },
  },
  'siren.stop': { title: 'Stop the alarm' },
  'locate.locate': { title: 'Find the robot', titleFormatted: 'Find the robot: [[on]]' },
  'vacuum_clean.resumeCleaning': { title: 'Resume cleaning' },
  // Homey's own "stop" pauses, so the job can be resumed; this one ends it.
  'vacuum_clean.stopCleaning': { title: 'End the cleaning job' },
  'vacuum_clean.stopReturnToDock': { title: 'Stop returning to the dock' },
  'vacuum_clean.startMapping': { title: 'Map the home without cleaning' },
  'vacuum_clean.stopSmartFollow': { title: 'Stop following' },
  // The first drives the robot to its dock; `washMops` below starts the dock's wash cycle.
  'vacuum_clean.startWashingMops': { title: 'Send the robot to wash its mops' },
  'vacuum_clean.stopWashingMops': { title: 'Stop washing the mops' },
  'vacuum_dock.emptyDust': { title: 'Empty the dust bin' },
  'vacuum_dock.washMops': { title: 'Wash the mops in the dock' },
  'vacuum_dock.dryMops': { title: 'Dry the mops in the dock' },
  // All four, unlike the vacuum: a mower carries no Homey state capability, so nothing else offers them.
  'mower.pauseMowing': { title: 'Pause mowing' },
  'mower.resumeMowing': { title: 'Resume mowing' },
  'mower.returnToDock': { title: 'Return to dock' },
  // The robot's cleaning settings, all three in one card because the SDK sends them in one message —
  // the device's `CleanParam` carries the type, the intensity and the water level together, so a card
  // per setting would be three cards each quietly restating the other two.
  'vacuum_clean.setCleanParam': {
    title: 'Set cleaning options',
    titleFormatted: 'Clean by [[cleanType]] at [[cleanExtent]] intensity, water level [[mopLevel]]',
  },
  // Play a gallery light-effect by its catalog id. The SDK takes a numeric `lightId` it publishes no
  // argument for, so the app carries its own field and passes the value straight through (see
  // `effect`), filled from the live gallery by name. Verified on T8L02; on any other model the SDK
  // refuses rather than send that family's captured bytes, and the card fails with the SDK's own
  // reason. The card is the Flow path to the same write the device's effect picker makes.
  'smart_light.setEffect': {
    title: 'Play a light effect',
    titleFormatted: 'Play light effect [[effect]]',
    pick: LIGHT_EFFECT_PICK,
  },
  // Run one of the robot's own saved cleaning scenes. Same shape as the light effect above and for the
  // same reason — the SDK takes a bare `sceneId` and publishes no argument for it — but the list is the
  // ROBOT's, read off its last scene report, so the card offers the names the user gave their scenes in
  // the eufy app. `scenes()` is what makes this better than sending 1..10 blind: a robot that holds no
  // scene offers nothing to pick rather than accepting an id it will refuse.
  'vacuum_clean.startScene': {
    title: 'Run a cleaning scene',
    titleFormatted: 'Run cleaning scene [[scene]]',
    pick: VACUUM_SCENE_PICK,
  },
  // Clean up to three rooms of the robot's map, picked by the names the drawn map shows. The SDK's
  // `cleanRooms(mapId, rooms)` takes ids it publishes no argument for, and each picked row carries the
  // map its room belongs to — so a room picked on one floor is never sent against another's map.
  // Watched on a T2351 in the SDK: the robot cleaned the rooms named.
  'vacuum_clean.cleanRooms': {
    title: 'Clean rooms',
    titleFormatted: 'Clean [[room]], [[room2]] and [[room3]]',
    pick: VACUUM_ROOM_PICK,
  },
  // Play one of the doorbell's quick responses at the visitor, the shipped ones and the user's own
  // recordings alike. The SDK takes a bare `voiceId` and publishes no argument for it, so the card picks
  // from the doorbell's own list by name. The SDK opens a brief live session to play it and tears it down.
  'doorbell.playQuickResponse': {
    title: 'Play a voice response',
    titleFormatted: 'Play voice response [[response]]',
    pick: QUICK_RESPONSE_PICK,
  },
};

/** What a card says: its name in the picker, and its sentence form once an argument is filled in. */
export interface ActionCopy {
  title: string;
  titleFormatted?: string;
  /**
   * A stepped action: the SDK verb moves one step, and the card takes a `steps` count the runtime
   * repeats. Adds the synthetic number argument the `titleFormatted` places, and marks the offered
   * action with `repeat: 'steps'`.
   */
  stepped?: boolean;
  /**
   * A timed action: the SDK method sounds for a fixed time, and the card takes the `seconds` the runtime
   * times itself — see `alarmNext` in lib/capability-map. Adds the number argument the `titleFormatted`
   * places.
   */
  timed?: boolean;
  /** What a HomeBase's card says instead; `omit` is an SDK argument it leaves off, for the runtime to fill in. */
  station?: { titleFormatted: string; omit: string };
  /**
   * A CATALOG action: the SDK method takes one id it does not publish an argument for, naming an entry
   * in a list that only exists at runtime. Adds the autocomplete the `titleFormatted` places and marks
   * the offered action with `rawArg`, so the runtime passes the chosen id straight to the method.
   * See {@link CatalogPick}.
   */
  pick?: CatalogPick;
}

/** The repeat-count argument a {@link ACTION_TITLES} entry marked `stepped` carries. */
const STEPS_ARG: FlowArg = { name: 'steps', type: 'number', title: { en: 'How many steps' }, min: 1, max: 10, step: 1 };

/** The duration argument a {@link ACTION_TITLES} entry marked `timed` carries. */
const SECONDS_ARG: FlowArg = { name: 'seconds', type: 'number', title: { en: 'For how long (seconds)' }, min: 1 };

/**
 * The argument a {@link CatalogPick} renders as.
 *
 * An AUTOCOMPLETE, not a number: a runtime catalog has no static domain to bake into the card, but the
 * app CAN offer the live list by name. The driver registers the autocomplete listener (see
 * {@link OfferedAction.autocomplete}); the run listener receives the chosen entry as an object and
 * takes its `id`. The user picks "Presidents Day" or "After dinner", never a bare number.
 */
function pickArgs(pick: CatalogPick): FlowArg[] {
  return pickArgNames(pick).map((name, index) =>
    index === 0
      ? { name, type: 'autocomplete', title: { en: pick.title } }
      : { name, type: 'autocomplete', title: { en: `${pick.title} ${index + 1}` }, required: false },
  );
}

/** The argument names of a {@link CatalogPick}, one per slot: `room`, `room2`, `room3`. */
function pickArgNames(pick: CatalogPick): string[] {
  return Array.from({ length: pick.slots ?? 1 }, (_, index) => (index === 0 ? pick.arg : `${pick.arg}${index + 1}`));
}

/** The name of the Event-image wait argument, so the generator, the runtime and a test agree on it. */
export const WAIT_ARG = 'seconds';

/** The name of the repeat argument, so the generator, the runtime and a test agree on it. */
export const REPEAT_ARG = STEPS_ARG.name;

/** The name of the light-effect argument, so the generator, the runtime and a test agree on it. */
export const EFFECT_ARG_NAME = LIGHT_EFFECT_PICK.arg;

/** The name of the cleaning-scene argument, so the generator, the runtime and a test agree on it. */
export const SCENE_ARG_NAME = VACUUM_SCENE_PICK.arg;

/** The name of the quick-response argument, so the generator, the runtime and a test agree on it. */
export const QUICK_RESPONSE_ARG_NAME = QUICK_RESPONSE_PICK.arg;

/** The names of the room arguments, so the generator, the runtime and a test agree on them. */
export const ROOM_ARG_NAMES = pickArgNames(VACUUM_ROOM_PICK);

/** The catalog an autocomplete argument is filled from — see {@link OfferedAction.autocomplete}. */
export type AutocompleteSource = 'lightEffects' | 'vacuumScenes' | 'vacuumRooms' | 'quickResponses' | 'ptzPresets' | 'passcodes' | 'attachedDevices';

/**
 * The methods a capability declares — its `method()` members.
 *
 * Read off the module table rather than a bound device, because Homey needs the cards to exist at
 * build time, long before any robot has been resolved. The table is the wider set of the two: whether
 * a given unit actually installed the method is decided at call time, off `describe()`.
 */
function methodMembersOf(capability: string): [string, ArgSpec[]][] {
  const module = (CAPABILITY_MODULES as Readonly<Record<string, { members?: Record<string, MethodMember> }>>)[
    capability
  ];
  return Object.entries(module?.members ?? {})
    .filter(([, member]) => typeof member?.method === 'function')
    .map(([name, member]) => [name, withArgDomains(capability, name, member.args ?? [])]);
}

/** A `method()` member, as far as building a card from it needs. */
interface MethodMember {
  method?: unknown;
  args?: readonly ArgSpec[];
}

/** An on/off dropdown, worded as the toggle cards word theirs. */
const STATE_ARG: FlowArg = {
  name: 'state',
  type: 'dropdown',
  title: { en: 'State' },
  values: [
    { id: 'on', label: { en: 'On' } },
    { id: 'off', label: { en: 'Off' } },
  ],
};

/** Where a lock can sit: a FamiLock S3 is a camera to the SDK, and has the lock's methods too. */
const LOCK_CARD_TILES: readonly Tile[] = ['lock', 'camera', 'doorbell'];

/** Narrows a card on a camera's tile to the cameras that are a lock as well. */
const LOCK_FILTER = 'capabilities=locked';

/** What both notification cards ask besides the device: the guard modes the SDK can write, and on or off. */
const NOTIFICATION_ARGS: readonly FlowArg[] = [
  STATE_ARG,
  {
    name: 'mode',
    type: 'dropdown',
    title: { en: 'Guard mode' },
    values: [
      { id: 'home', label: { en: 'Home' } },
      { id: 'away', label: { en: 'Away' } },
      { id: 'custom1', label: { en: 'Custom 1' } },
    ],
  },
];

/** The picker over the passcodes this app added to the lock. */
const PASSCODE_PICK: FlowArg = { name: 'passcode', type: 'autocomplete', title: { en: 'Passcode' } };

/** A field of the picked autocomplete row. */
const picked = (row: unknown, field: string): unknown => (row as Record<string, unknown> | undefined)?.[field];

/** The code and name every add-passcode card asks first, and the SDK arguments they make. */
const PASSCODE_ARGS: FlowArg[] = [
  { name: 'code', type: 'text', title: { en: 'Passcode (digits only)' } },
  { name: 'name', type: 'text', title: { en: 'Name' } },
];
const passcodeFor = ({ code, name }: Readonly<Record<string, unknown>>): [string, string] => [String(name).trim(), String(code).trim()];

/** What the color channels card asks: the five channels of the SDK's `RgbcwColor`, in its range. */
const RGBCW_ARGS = [
  ['red', 'Red'],
  ['green', 'Green'],
  ['blue', 'Blue'],
  ['warmWhite', 'Warm white'],
  ['coldWhite', 'Cold white'],
].map(([name, title]): FlowArg => ({ name: name!, type: 'number', title: { en: title! }, min: 0, max: 255, step: 1 }));

/** A Flow `date` argument, which Homey hands over as `dd-mm-yyyy`, as the `yyyy-mm-dd` day the SDK takes. */
const isoDay = (date: unknown): string => String(date).split('-').reverse().join('-');

/** The weekdays a passcode can repeat on, in the SDK's own names, Monday first. */
const WEEKDAY_OPTIONS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'].map((day) => ({ id: day.toLowerCase(), title: { en: day } }));

/**
 * The cards over an SDK method that takes arguments it publishes no spec for, so this app lays them out
 * itself: {@link args} is what the card asks and `call` the SDK arguments they make. Hand-written like
 * {@link CLIENT_ACTIONS}, and each is narrowed to the devices that have the method.
 */
export const ARGUMENT_ACTIONS: readonly (Omit<OfferedAction, 'id' | 'call'> &
  Required<Pick<OfferedAction, 'titleFormatted' | 'filter' | 'call'>> & { tiles: readonly Tile[]; card?: string })[] = [
  {
    capability: 'ptz',
    method: 'preset',
    tiles: ['camera', 'doorbell'],
    title: 'Go to a saved position',
    titleFormatted: 'Go to saved position [[position]]',
    args: [{ name: 'position', type: 'autocomplete', title: { en: 'Position' } }],
    autocomplete: 'ptzPresets',
    rawArg: 'position',
    filter: `capabilities=${PTZ_CAPABILITY}`,
    call: ({ position }) => [picked(position, 'id')],
  },
  {
    capability: 'ptz',
    method: 'zoom',
    tiles: ['camera', 'doorbell'],
    title: 'Zoom the camera',
    titleFormatted: 'Zoom the camera to [[zoom]]×',
    args: [{ name: 'zoom', type: 'number', title: { en: 'Zoom' }, min: 1, max: 8, step: 0.1 }],
    filter: 'capabilities=eufy_zoom',
    call: ({ zoom }) => [Number(zoom)],
  },
  {
    capability: 'light',
    method: 'setAutoSpotlight',
    tiles: ['camera', 'doorbell'],
    title: 'Set the motion-activated light',
    titleFormatted: 'Turn the motion-activated light [[state]], at [[brightness]]% for [[seconds]] seconds',
    hint: 'Replaces the whole setting on the camera, including a schedule set in the eufy app.',
    args: [
      STATE_ARG,
      { name: 'brightness', type: 'number', title: { en: 'Brightness' }, min: 1, max: 100, step: 1 },
      SECONDS_ARG,
    ],
    filter: `capabilities=${customIdFor('light', 'light')}`,
    call: ({ state, brightness, seconds }) => [state === 'on', { brightness: Number(brightness), time: Number(seconds) }],
  },
  {
    capability: 'rtsp',
    method: 'setRecordingMode',
    tiles: ['camera', 'doorbell'],
    title: 'Set NAS recording',
    titleFormatted: 'Set NAS recording to [[mode]]',
    hint: 'Continuous recording keeps the camera streaming and empties a battery quickly.',
    args: [
      {
        name: 'mode',
        type: 'dropdown',
        title: { en: 'Recording Mode' },
        values: [
          { id: '0', label: { en: 'Events' } },
          { id: '1', label: { en: 'Continuous' } },
        ],
      },
    ],
    filter: `capabilities=${customIdFor('rtsp', 'recordingMode')}`,
    call: ({ mode }) => [Number(mode)],
  },
  {
    capability: 'lock',
    method: 'unlock',
    tiles: ['camera'],
    title: 'Open the lid',
    titleFormatted: 'Open the lid',
    args: [],
    filter: 'capabilities=eufy_lid',
    call: () => [],
  },
  {
    capability: 'lock',
    method: 'setAutoLock',
    tiles: LOCK_CARD_TILES,
    title: 'Turn auto-lock on or off',
    titleFormatted: 'Turn auto-lock [[state]], after [[seconds]] seconds',
    hint: 'Leave the seconds empty to keep the delay the lock has now.',
    args: [STATE_ARG, { ...SECONDS_ARG, title: { en: 'Delay (seconds)' }, max: 3600, step: 1, required: false }],
    filter: 'capabilities=eufy_auto_lock',
    call: ({ state, seconds }) => [state === 'on', ...(seconds ? [Number(seconds)] : [])],
  },
  {
    capability: 'contact',
    method: 'setOpenAlert',
    tiles: ['sensor'],
    title: 'Set the left-open alert',
    titleFormatted: 'Turn the left-open alert [[state]], after [[minutes]] minutes',
    args: [
      STATE_ARG,
      {
        name: 'minutes',
        type: 'dropdown',
        title: { en: 'Minutes' },
        values: ['5', '10', '15', '30', '60'].map((id) => ({ id, label: { en: id } })),
      },
    ],
    filter: `capabilities=${customIdFor('contact', 'openAlert')}`,
    call: ({ state, minutes }) => [state === 'on', Number(minutes)],
  },
  {
    capability: 'lock',
    method: 'addPasscode',
    tiles: LOCK_CARD_TILES,
    title: 'Add a passcode',
    titleFormatted: 'Add passcode [[code]] for [[name]], valid [[when]]',
    args: [
      ...PASSCODE_ARGS,
      {
        name: 'when',
        type: 'dropdown',
        title: { en: 'Valid' },
        values: [
          { id: 'once', label: { en: 'Once' } },
          { id: 'always', label: { en: 'Always' } },
        ],
      },
    ],
    filter: 'capabilities=eufy_passcodes',
    call: (values) => [...passcodeFor(values), ...(values.when === 'always' ? [] : [{ once: true }])],
  },
  {
    capability: 'lock',
    method: 'addPasscode',
    card: 'addPasscodeTimeSpan',
    tiles: LOCK_CARD_TILES,
    title: 'Add a passcode for a time span',
    titleFormatted: 'Add passcode [[code]] for [[name]], valid from [[from]] [[fromTime]] until [[until]] [[untilTime]]',
    hint: 'Dates and times are on the lock\'s own clock.',
    args: [
      ...PASSCODE_ARGS,
      { name: 'from', type: 'date', title: { en: 'From' } },
      { name: 'fromTime', type: 'time', title: { en: 'From time' } },
      { name: 'until', type: 'date', title: { en: 'Until' } },
      { name: 'untilTime', type: 'time', title: { en: 'Until time' } },
    ],
    filter: 'capabilities=eufy_passcodes',
    call: (values) => [...passcodeFor(values), { starts: `${isoDay(values.from)}T${String(values.fromTime)}`, ends: `${isoDay(values.until)}T${String(values.untilTime)}` }],
  },
  {
    capability: 'lock',
    method: 'addPasscode',
    card: 'addPasscodeWeekdays',
    tiles: LOCK_CARD_TILES,
    title: 'Add a passcode for certain weekdays',
    titleFormatted: 'Add passcode [[code]] for [[name]], valid on [[days]] from [[from]] until [[until]]',
    hint: 'Dates are on the lock\'s own clock.',
    args: [
      ...PASSCODE_ARGS,
      { name: 'days', type: 'multiselect', title: { en: 'Weekdays' }, conjunction: 'and', options: WEEKDAY_OPTIONS },
      { name: 'from', type: 'date', title: { en: 'From' } },
      { name: 'until', type: 'date', title: { en: 'Until' } },
    ],
    filter: 'capabilities=eufy_passcodes',
    call: (values) => [...passcodeFor(values), { starts: isoDay(values.from), ends: isoDay(values.until), days: values.days }],
  },
  {
    capability: 'lock',
    method: 'changePasscode',
    tiles: LOCK_CARD_TILES,
    title: 'Change a passcode',
    titleFormatted: 'Change passcode [[passcode]] to [[code]]',
    args: [PASSCODE_PICK, { name: 'code', type: 'text', title: { en: 'Passcode (digits only)' } }],
    autocomplete: 'passcodes',
    rawArg: 'passcode',
    filter: 'capabilities=eufy_passcodes',
    call: ({ passcode, code }) => [picked(passcode, 'id'), String(code).trim()],
  },
  {
    capability: 'lock',
    method: 'deleteUser',
    tiles: LOCK_CARD_TILES,
    title: 'Remove a passcode',
    titleFormatted: 'Remove passcode [[passcode]]',
    args: [PASSCODE_PICK],
    autocomplete: 'passcodes',
    rawArg: 'passcode',
    filter: 'capabilities=eufy_passcodes',
    call: ({ passcode }) => [picked(passcode, 'shortUserId')],
  },
  {
    capability: 'arming',
    method: 'setDeviceNotification',
    tiles: ['camera', 'doorbell'],
    title: 'Turn eufy notifications on or off for a guard mode',
    titleFormatted: 'Turn eufy notifications [[state]] in guard mode [[mode]]',
    args: [...NOTIFICATION_ARGS],
    filter: 'capabilities=eufy_mode_notifications',
    // `null` is the device itself: EufyDeviceBase.runArguments turns the target into its channel.
    call: ({ state, mode }) => [mode, null, state === 'on'],
  },
  {
    capability: 'arming',
    method: 'setDeviceNotification',
    tiles: ['station'],
    title: "Turn a device's eufy notifications on or off for a guard mode",
    titleFormatted: 'Turn eufy notifications of [[target]] [[state]] in guard mode [[mode]]',
    args: [{ name: 'target', type: 'autocomplete', title: { en: 'Device' } }, ...NOTIFICATION_ARGS],
    autocomplete: 'attachedDevices',
    rawArg: 'target',
    filter: 'capabilities=eufy_mode_notifications',
    call: ({ target, state, mode }) => [mode, picked(target, 'id'), state === 'on'],
  },
  {
    capability: 'smart_light',
    method: 'setColorRgbcw',
    tiles: ['light'],
    title: 'Set the color channels',
    titleFormatted: 'Set red [[red]], green [[green]], blue [[blue]], warm white [[warmWhite]], cold white [[coldWhite]]',
    hint: 'Each channel goes from 0 to 255. For a pure white, set red, green and blue to 0.',
    args: RGBCW_ARGS,
    filter: 'capabilities=eufy_rgbcw',
    call: (values) => [Object.fromEntries(RGBCW_ARGS.map(({ name }) => [name, Number(values[name])]))],
  },
];

/** Every action card a tile offers, ordered by id so the generated file has a stable diff. */
export function offeredActions(tile: Tile): OfferedAction[] {
  const out: OfferedAction[] = [];
  const claimed = new Map<string, string>();
  for (const capability of TILE_CAPABILITIES[tile]) {
    for (const [method, args] of methodMembersOf(capability)) {
      const copy = ACTION_TITLES[`${capability}.${method}`];
      if (!copy || !isOfferedOnTile(tile, capability, method)) continue;
      const onStation = tile === 'station' ? copy.station : undefined;
      const titleFormatted = onStation?.titleFormatted ?? copy.titleFormatted;
      const id = actionIdFor(tile, method);
      const filter =
        CAPABILITY_CARD_FILTER[`${capability}.${method}`] ??
        CAPABILITY_CARD_FILTER[`${tile}.${capability}`] ??
        CAPABILITY_CARD_FILTER[capability];
      const owner = claimed.get(id);
      if (owner) throw new Error(`flow action ${id}: claimed by both ${owner} and ${capability}.${method}`);
      claimed.set(id, `${capability}.${method}`);
      // An optional argument with no options to offer and no wording here is left off the card, which then
      // calls the method without it: `siren.stop(types?)` stops whatever is sounding.
      const methodArgs = args
        .filter((arg) => arg.name !== onStation?.omit)
        .filter((arg) => !(arg.optional && !arg.values?.length && !ACTION_ARG_TITLES[`${capability}.${method}.${arg.name}`]))
        .map((arg) => flowArgFor(capability, `${capability}.${method}.${arg.name}`, arg));
      out.push({
        capability,
        method,
        id,
        title: copy.title,
        ...(titleFormatted ? { titleFormatted } : {}),
        // A stepped action appends the repeat-count argument the SDK method itself does not take; a
        // catalog action supplies the whole (single) argument the SDK does not publish one for, as an
        // autocomplete filled from a live list.
        args: copy.pick ? pickArgs(copy.pick) : copy.stepped ? [...methodArgs, STEPS_ARG] : copy.timed ? [...methodArgs, SECONDS_ARG] : methodArgs,
        ...(copy.stepped ? { repeat: REPEAT_ARG } : {}),
        ...(copy.timed ? { timed: SECONDS_ARG.name } : {}),
        ...(copy.pick ? { rawArg: copy.pick.arg, autocomplete: copy.pick.source } : {}),
        ...(copy.pick && (copy.pick.slots ?? 1) > 1 ? { rawArgs: pickArgNames(copy.pick) } : {}),
        ...(filter ? { filter } : {}),
      });
    }
  }
  for (const { tiles, card, ...action } of ARGUMENT_ACTIONS) {
    if (tiles.includes(tile)) out.push({ ...action, id: actionIdFor(tile, card ?? action.method) });
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

// ── operations that are not capabilities ──

/**
 * An operation on the CLIENT rather than on a capability.
 *
 * `describe()` cannot report these by construction: they live on `EufyMega`, not in a capability
 * module, so no amount of manifest reading will surface them and this app has to name them itself.
 * Which makes this table the exception to every rule above — it is hand-written, and each entry is a
 * promise that the operation exists and is wire-confirmed, with nothing generated to check it
 * against. Keep it to operations the SDK has verified on real hardware.
 */
export interface ClientAction {
  id: string;
  /** What to run. `EufyDeviceBase.runClientAction` dispatches on it. */
  method: 'reboot' | 'snapshot';
  /**
   * Where the operation lives.
   *
   * `client` is a method on `EufyMega` taking the serial. `device` is this app's own work — no SDK
   * method exists to check it against, which is worth saying out loud in a table whose whole point is
   * that nothing generated verifies it.
   */
  target: 'client' | 'device';
  /** The tiles that offer it. */
  tiles: readonly Tile[];
  title: string;
  hint?: string;
  /**
   * A narrowing of the card's device argument beyond its tile, as {@link OfferedAction.filter} spells
   * one. Absent offers the card on every device in the tile.
   */
  filter?: string;  /**
   * The Homey platforms the card is offered on, written to the card's `platforms`. Absent offers it
   * wherever the app runs.
   */
  platforms?: readonly ('local' | 'cloud')[];
}

export const CLIENT_ACTIONS: readonly ClientAction[] = [
  /**
   * Take a snapshot — ON DEMAND, which is the whole point of it being a card.
   *
   * The Snapshot image serves the last still taken; this is what takes a new one. Homey calls an
   * image's producer whenever it renders the tile, so a producer that captured live would open a P2P
   * stream every time a dashboard drew the camera — on a battery camera, repeatedly, for nobody. The
   * old app draws the same line and for the same reason: a capture the user asks for.
   *
   * The card is not the only surface any more — the tile carries a button (`eufy_snapshot`) that runs
   * this same method. The card stays because a Flow is the other half of "on demand": a doorbell press
   * or a detection asking for a picture is exactly when nobody is standing at the tile.
   *
   * Local only: the still is decoded by an `ffmpeg` child, and Homey Cloud spawns nothing.
   */
  ...(['camera', 'doorbell'] as const).map((tile) => ({
    id: actionIdFor(tile, 'snapshot'),
    method: 'snapshot' as const,
    target: 'device' as const,
    tiles: [tile],
    title: 'Take a snapshot',
    hint: 'Opens the camera briefly, takes a still, and updates its Snapshot image.',
    platforms: ['local'] as const,
  })),
  {
    id: actionIdFor('station', 'reboot'),
    method: 'reboot',
    target: 'client',
    // HomeBases only — the SDK refuses a non-HomeBase serial rather than doing nothing, and the
    // station tile is the only one whose devices can be one.
    tiles: ['station'],
    title: 'Restart the HomeBase',
    hint: 'The hub drops its connection and comes back after a minute or two. Every device behind it is offline until it does.',
  },
  /**
   * Restart a camera or doorbell that is its own station.
   *
   * The same `EufyMega.reboot` as the HomeBase card. The restart goes to the station that owns the P2P
   * session, so the SDK accepts a standalone camera and refuses one attached to a HomeBase rather than
   * restart the base. The card is filtered on {@link STANDALONE_CAPABILITY} so an attached camera is
   * never offered it; for one of those the HomeBase card is the restart.
   */
  ...(
    [
      ['camera', 'Restart the camera'],
      ['doorbell', 'Restart the doorbell'],
    ] as const
  ).map(([tile, title]) => ({
    id: actionIdFor(tile, 'reboot'),
    method: 'reboot' as const,
    target: 'client' as const,
    tiles: [tile],
    title,
    hint: 'It drops its connection and comes back after a minute or two.',
    filter: `capabilities=${STANDALONE_CAPABILITY}`,
  })),
];

/** The client operations one tile offers. */
export function clientActionsFor(tile: Tile): ClientAction[] {
  return CLIENT_ACTIONS.filter((a) => a.tiles.includes(tile));
}

// ── questions that are not capability reads ──

/**
 * A Flow question this app answers about its own work rather than by reading a capability.
 *
 * `EufyDeviceBase.runClientCondition` dispatches on it.
 */
export type ClientQuestion = 'eventImage' | 'detectedPerson' | 'detectedPersonContains';

/** The recognised person's name: the token the trigger cards carry, and the argument the condition card asks with. */
export const PERSON_TOKEN = 'person';

/**
 * A condition card with no capability behind it.
 *
 * The condition half of {@link CLIENT_ACTIONS}, and hand-written for the same reason: the question is
 * about something this app does, so nothing in `describe()` can report it and nothing generated can
 * check it. Every other condition card in the manifest is derived from a capability
 * (`toggleCapabilitiesForTile`, `valueCapabilitiesForTile`); these are the exceptions, and the table
 * is meant to stay short.
 */
export interface ClientCondition {
  id: string;
  /** What to ask. See {@link ClientQuestion}. */
  question: ClientQuestion;
  /** The tiles that offer it. */
  tiles: readonly Tile[];
  title: string;
  /**
   * The card's sentence form, with `[[arg]]` where the argument goes.
   *
   * Required here rather than optional as it is on an action: every card in this table takes an
   * argument, and Homey's `verified` level refuses one that takes an argument without it.
   */
  titleFormatted: string;
  hint: string;
  args: FlowArg[];
  /** The device-argument narrowing, as {@link detectionCardFilter} spells one. */
  filter?: string;
}

/**
 * The tiles whose devices carry an Event image: the cameras, whose detections bring a push thumbnail.
 *
 * Shared by the condition card that waits for that picture and the option on the detection trigger
 * cards that does the same wait, so the two are offered on exactly the same devices.
 */
export const EVENT_IMAGE_TILES: readonly Tile[] = ['camera', 'doorbell'];

export const CLIENT_CONDITIONS: readonly ClientCondition[] = [
  /**
   * Wait for the picture the detection is bringing.
   *
   * A detection fires BEFORE its thumbnail has been downloaded — the SDK emits the event in the same
   * tick it starts the download — so a Flow that attaches the Event image straight away attaches the
   * previous event's picture. This is the card that holds the Flow until the new one is retained,
   * and the answer is a real yes or no: a detection that brings no thumbnail at all says no rather
   * than hanging, so the Flow can carry on with its other branch. See lib/event-image.ts.
   *
   * A condition rather than an argument on each of the twelve detection triggers: one card, opt-in,
   * on the Flows that attach a picture and out of the way of the ones that do not.
   */
  ...EVENT_IMAGE_TILES.map((tile) => ({
    id: conditionIdFor(tile, 'eventImage'),
    question: 'eventImage' as const,
    tiles: [tile],
    title: 'A new Event image !{{has|has not}} arrived',
    titleFormatted: 'A new Event image !{{has|has not}} arrived within [[seconds]] seconds',
    hint:
      'Waits for the camera to finish downloading the thumbnail for the detection that started this ' +
      'Flow, then updates the Event image. Put it after a detection trigger and before the card that ' +
      'sends the picture. Answers no if no new picture arrives in time.',
    args: [
      {
        name: WAIT_ARG,
        type: 'number' as const,
        title: { en: 'Wait up to (seconds)' },
        min: MIN_WAIT_SECONDS,
        max: MAX_WAIT_SECONDS,
        step: 1,
      },
    ],
  })),
  /** Who the last person detection recognised, for a Flow that treats one person differently. */
  ...(['camera', 'doorbell'] as const).map((tile) => ({
    id: conditionIdFor(tile, 'detectedPerson'),
    question: 'detectedPerson' as const,
    tiles: [tile],
    title: 'The detected person !{{is|is not}}',
    titleFormatted: 'The detected person !{{is|is not}} [[person]]',
    hint:
      'Checks the name of the last person this device detected. Put it after a person detection ' +
      'trigger and enter the name as it is in the eufy app. Answers no when the last person was not recognised.',
    args: [{ name: PERSON_TOKEN, type: 'text' as const, title: { en: 'Person' } }],
    filter: detectionCardFilter('personDetected'),
  })),
  /** The same question by part of the name, for one person enrolled under several face profiles. */
  ...(['camera', 'doorbell'] as const).map((tile) => ({
    id: conditionIdFor(tile, 'detectedPersonContains'),
    question: 'detectedPersonContains' as const,
    tiles: [tile],
    title: "The detected person's name !{{contains|does not contain}}",
    titleFormatted: "The detected person's name !{{contains|does not contain}} [[person]]",
    hint:
      'Checks whether the name of the last person this device detected contains this text. Capitals do not ' +
      'matter. Put it after a person detection trigger. "Alex" matches both "Alex" and "Alex glasses". ' +
      'Answers no when the last person was not recognised.',
    args: [{ name: PERSON_TOKEN, type: 'text' as const, title: { en: 'Part of the name' } }],
    filter: detectionCardFilter('personDetected'),
  })),
];

/** The questions one tile offers as condition cards. */
export function clientConditionsFor(tile: Tile): ClientCondition[] {
  return CLIENT_CONDITIONS.filter((c) => c.tiles.includes(tile));
}

// ── triggers this app narrows for itself ──

/**
 * The narrowing `EufyDeviceBase.fireTriggers` applies to decide whether a client trigger fires.
 *
 * A discriminant rather than a predicate on the table, for the same reason {@link ClientQuestion} is
 * one: the table is manifest copy that the GENERATOR reads with no device in front of it, and the
 * decision needs the device's last push. The two halves meet on this name.
 */
export type ClientTriggerKind = 'knownPerson' | 'alarmOff' | 'alarmCountdown' | 'lockMoved' | 'lockWarning';

/** The token carrying what a lock warned about. */
export const LOCK_WARNING_TOKEN = 'warning';

/**
 * A trigger card this app fires itself, riding an SDK event it narrows.
 *
 * The trigger half of {@link CLIENT_CONDITIONS}: every other trigger in the manifest is one SDK
 * event's card ({@link cardEventsForTile}), and these are the exceptions — a card for a distinction
 * the wire makes that the SDK's semantic event does not carry. Like that table, it is meant to stay
 * short, and a card here must ride a real event rather than invent an occasion to fire.
 */
export interface ClientTrigger {
  id: string;
  /** The discriminant the runtime dispatches on. */
  kind: ClientTriggerKind;
  /** The SDK event that can fire it. The card never fires on anything else. */
  event: string;
  tiles: readonly Tile[];
  title: string;
  hint: string;
  /** Tokens the card carries, same shape as any other trigger's. */
  tokens?: readonly { name: string; type: string; title: string; example?: string }[];
  /** The device-argument narrowing, as {@link detectionCardFilter} spells one. */
  filter?: string;
}

export const CLIENT_TRIGGERS: readonly ClientTrigger[] = [
  /**
   * A person the account has ENROLLED, told apart from a person at all.
   *
   * eufy distinguishes three things and the SDK carries two of them. `STRANGER_PERSON_DETECTION`
   * (3112) is somebody unrecognised and has its own semantic event, `strangerDetected`, so the card
   * for "not one of us" already exists. The other two collapse: `IDENTITY_PERSON_DETECTION` (3111),
   * which names an enrolled face, and a plain `FACE_DETECTION`, which says only that a person was
   * seen, BOTH arrive as `personDetected` — so "A person was detected" fires for the household and
   * the stranger alike, and a Flow that should only greet the household cannot be built from it.
   *
   * The distinction is in the push rather than the event: 3111 carries the identity fields
   * `personClaimFrom` reads and a bare face detection carries none. That claim is what this card
   * fires on — the camera said WHO, whether or not the roster can put a name to the id. An account
   * whose faces live on the HomeBase gets `Person 12` in the token and still gets the trigger,
   * because the camera recognising somebody is the fact the card is about (see lib/faces.ts).
   *
   * Not a filter on the existing card, and not a replacement for it: "A person was detected" stays
   * the card for "somebody is there", which is what most Flows want and the only thing a camera that
   * reports no identity can say.
   */
  ...(['camera', 'doorbell'] as const).map((tile) => ({
    id: triggerIdFor(tile, 'knownPersonDetected'),
    kind: 'knownPerson' as const,
    event: 'personDetected',
    tiles: [tile],
    title: 'A known person was detected',
    hint:
      'Fires only when the camera recognised an enrolled face. A person it did not recognise fires ' +
      '"An unrecognised person was detected" instead, and "A person was detected" fires for both. ' +
      'The Person token is the name, or "Person" and the id where the account keeps its faces on ' +
      'the HomeBase.',
    tokens: [{ name: PERSON_TOKEN, type: 'string', title: 'Person', example: 'Alex' }],
    filter: detectionCardFilter('personDetected'),
  })),
  /**
   * The alarm stopping, as a card of its own.
   *
   * The SDK reports the whole alarm lifecycle as one `alarm` event whose `phase` is `triggered`,
   * `delayed` for the countdown, or `stopped`. That event's own card is the alarm starting to sound
   * (see {@link eventCardFires}); this is the other edge. The SDK reads `stopped` only off the stop
   * code it has seen on the wire, so a stop it cannot name yet fires nothing rather than a wrong card.
   * A guard mode change after an alarm fires this card too: see `EufyDeviceBase.onEufyEvent`.
   */
  {
    id: triggerIdFor('station', 'alarmOff'),
    kind: 'alarmOff',
    event: 'alarm',
    tiles: ['station'],
    title: 'The alarm turned off',
    hint: 'Fires when the alarm is stopped.',
  },
  {
    id: triggerIdFor('station', 'alarmCountdown'),
    kind: 'alarmCountdown',
    event: 'alarm',
    tiles: ['station'],
    title: 'The alarm countdown started',
    hint: 'Fires when the alarm is about to sound, while it can still be stopped.',
  },
  /**
   * The bolt moving, on the tiles a FamiLock S3 sits on. They list no `lock` capability, whose cards would
   * then be offered on every camera, so the lock tile's own event card is not theirs.
   */
  ...(['camera', 'doorbell'] as const).map((tile) => ({
    id: triggerIdFor(tile, 'lockMoved'),
    kind: 'lockMoved' as const,
    event: 'lockState',
    tiles: [tile],
    title: EVENT_TITLES['lockState']!,
    hint: 'Fires however the lock was turned: by hand, with a code or from an app.',
    filter: LOCK_FILTER,
  })),
  /** The lock's own warnings, which the SDK reports on the same `lockState` event as the bolt moving. */
  ...LOCK_CARD_TILES.map((tile) => ({
    id: triggerIdFor(tile, 'lockWarning'),
    kind: 'lockWarning' as const,
    event: 'lockState',
    tiles: [tile],
    title: 'The lock gave a warning',
    hint: 'Fires for a low battery, too many wrong codes, forced entry, a jam and the like. The Warning token says which.',
    tokens: [{ name: LOCK_WARNING_TOKEN, type: 'string', title: 'Warning', example: 'The battery is low' }],
    ...(tile === 'lock' ? {} : { filter: LOCK_FILTER }),
  })),
];

/** The client triggers one tile offers, optionally only those riding one event. */
export function clientTriggersFor(tile: Tile, event?: string): ClientTrigger[] {
  return CLIENT_TRIGGERS.filter((t) => t.tiles.includes(tile) && (event === undefined || t.event === event));
}

// ── waiting for the Event image on a detection trigger ──

/**
 * The line a detection card's info hint gains on a tile with an Event image, pointing at the device
 * setting that holds the Flow until the detection's own picture is retained (`EVENT_IMAGE_WAIT_SETTING`
 * in lib/preferences.ts). The wait is a setting rather than an argument so the card's sentence stays
 * the detection alone.
 */
export const IMAGE_WAIT_HINT =
  'To send the picture of this detection rather than the previous one, turn on "Wait for the Event ' +
  'image" in the device settings.';

/**
 * The trigger cards on a tile that the Event-image wait applies to: every card a detection fires — its
 * own, the generic "Anything was detected", and a client trigger riding one — on a tile with an Event
 * image. Each carries {@link IMAGE_WAIT_HINT}.
 */
export function imageTriggerIdsFor(tile: Tile): string[] {
  if (!EVENT_IMAGE_TILES.includes(tile)) return [];
  const events = cardEventsForTile(tile).filter(isDetection);
  if (!events.length) return [];
  return [
    ...events.map((event) => triggerIdFor(tile, event)),
    anyDetectionIdFor(tile),
    ...clientTriggersFor(tile)
      .filter((t) => isDetection(t.event))
      .map((t) => t.id),
  ];
}

// ── toggle capabilities (writable booleans) ──

/**
 * A writable-boolean custom capability, offered as Flow cards.
 *
 * These are the switches the device reports as settings — status LED, motion detection, and the
 * rest. Whether the tile shows a button for one (`hidden === false`) or keeps
 * it off the tile (`hidden === true`, see `TILE_HIDDEN`), the same pair of Flow cards operates it: a
 * SET action and an IS condition. Both ride the capability itself — the action sets its value, which
 * runs the write listener the device already registered; the condition reads it back — so there is no
 * second SDK binding to keep in step, only the capability that is there either way.
 */
export interface ToggleCard {
  /** The custom capability id this operates (`eufy_camera_statusled`). */
  capabilityId: string;
  /** The SDK capability and property behind it. */
  capability: string;
  property: string;
  /** The human name, shared with the capability's own tile title. */
  title: string;
  /** Whether the tile hides the button, so the card is the control's only surface. */
  hidden: boolean;
  /**
   * The set-action card's id, or absent where the device only REPORTS the boolean.
   *
   * A read-only boolean still earns its condition card — "child lock is on" is as good a Flow
   * question as any — but there is nothing to set, so offering a card that writes it would be a
   * control that can only fail.
   */
  actionId?: string;
  /** The is-condition card's id. */
  conditionId: string;
  /** A narrowing of the condition card's device argument, as {@link ValueCard.filter}. */
  filter?: string;
}

/**
 * Toggle card ids, namespaced by tile.
 *
 * A capability is app-global, but a Flow card must be unique across the WHOLE app, and camera and
 * doorbell share the same capabilities — so a card keyed by capability alone collides between them.
 * The tile prefix is the same fix the trigger and action cards already use (`eufy_<tile>_…`); the
 * `eufy_` on the capability id is dropped so the prefix does not double.
 */
export function toggleActionId(tile: Tile, capabilityId: string): string {
  return `eufy_${tile}_${capabilityId.slice(CUSTOM_PREFIX.length)}_set`;
}

/** {@link toggleActionId} for the condition card. */
export function toggleConditionId(tile: Tile, capabilityId: string): string {
  return `eufy_${tile}_${capabilityId.slice(CUSTOM_PREFIX.length)}_is`;
}

/**
 * A capability's boolean properties and whether each can be WRITTEN, which decides how many cards it
 * gets: a writable one gets a set action and an is-condition, a read-only one gets the condition.
 *
 * Read-only ones used to be dropped here, and that left twenty capabilities on the robot tile alone —
 * `childLock`, `petMode`, `hasValidMap`, `poopAvoidance`, the do-not-disturb flags — as rows a Flow
 * could see and not ask about. The same omission the value cards had for numbers: a control needs a
 * write, a QUESTION does not.
 *
 * `properties` plus the BORROWED reads plus the write-only members, which is every shape a boolean
 * reaches this app in — a borrower decodes a field out of another member's payload and publishes no
 * spec of its own, and a write-only member has no getter and so is absent from `properties` too.
 */
function booleansOf(capability: string): { property: string; writable: boolean }[] {
  const module = (
    CAPABILITY_MODULES as Readonly<Record<string, { properties?: readonly { name: string; type: string; writable?: boolean }[] }>>
  )[capability];
  const out: { property: string; writable: boolean }[] = [];
  for (const spec of [...(module?.properties ?? []), ...borrowedProperties(capability)]) {
    if (spec.type !== 'bool' || isWithheld(capability, spec.name)) continue;
    // A param with no typed getter never reaches a device, so a card asking about it cannot be answered.
    if (isUnexposed(capability, spec.name)) continue;
    // A boolean that maps to a STANDARD Homey capability (`onoff`, `locked`, `volume_mute`) is left to
    // Homey's own richer, translated cards — ours beside them would be duplicates.
    const std = STANDARD[`${capability}.${spec.name}`];
    if (std && !std.alsoCustom) continue;
    out.push({ property: spec.name, writable: Boolean(spec.writable) && hasWriteRoute(spec.name) });
  }
  // Write-only members have no getter, so they are absent from `properties` and need their own pass.
  for (const wo of writeOnlyMembers(capability)) {
    if (wo.read.type !== 'bool' || isWithheld(wo.capability, wo.member)) continue;
    out.push({ property: wo.member, writable: true });
  }
  return out;
}

/**
 * Every toggle card a tile offers, ordered by capability id so the generated file has a stable diff.
 *
 * Both the tile's shown buttons and its hidden settings are here — the card set is the same for both;
 * only the tile button differs. Deduplicated by capability id, since a tile lists each capability once.
 */
export function toggleCapabilitiesForTile(tile: Tile): ToggleCard[] {
  const out: ToggleCard[] = [];
  const seen = new Set<string>();
  for (const capability of TILE_CAPABILITIES[tile]) {
    for (const { property, writable } of booleansOf(capability)) {
      if (!isOfferedOnTile(tile, capability, property)) continue;
      const capabilityId = customIdFor(capability, property);
      if (seen.has(capabilityId)) continue;
      seen.add(capabilityId);
      out.push({
        capabilityId,
        capability,
        property,
        title: titleForCapability(capabilityId, property),
        hidden: isTileHidden(capability, property),
        ...(writable ? { actionId: toggleActionId(tile, capabilityId) } : {}),
        conditionId: toggleConditionId(tile, capabilityId),
        ...(narrowsToControl(tile, capability, property) ? { filter: `capabilities=${capabilityId}` } : {}),
      });
    }
  }
  return out.sort((a, b) => a.capabilityId.localeCompare(b.capabilityId));
}

// ── value capabilities (writable numbers, and anything with a named domain) ──

/**
 * A capability that holds a VALUE rather than a switch, offered as Flow cards.
 *
 * The third of the three kinds of card this file builds, and the one that was missing. A method gets
 * an action card ({@link offeredActions}); a writable boolean gets a set/is pair
 * ({@link toggleCapabilitiesForTile}); everything else — a robot's suction level, a siren's volume
 * and alarm duration, a camera's night vision, a doorbell's chime — had nothing at all. Homey
 * generates cards for its own standard capabilities and none for a custom one, so a value this app
 * generated a capability for was reachable only by opening the device and moving the control by hand.
 *
 * What a value gets depends on what is known about it, and the two questions are independent:
 *
 *   - a NAMED DOMAIN (an enum's labels, or a decoded set like a robot's activity states) means a
 *     dropdown can be offered, so it gets an IS condition and a BECOMES trigger;
 *   - being WRITABLE means it gets a SET action — a dropdown where the domain is named, a number
 *     field otherwise.
 *
 * A plain unbounded number with no domain gets only the SET action: "is greater than" wants a
 * comparison this app does not model, and a trigger on every change of a raw reading is noise.
 */
export interface ValueCard {
  /** The custom capability id this operates (`eufy_suction_suction`). */
  capabilityId: string;
  /** The SDK capability and property behind it. */
  capability: string;
  property: string;
  /** The human name, shared with the capability's own tile title. */
  title: string;
  /** The Homey capability's own type, which decides how a card's argument is rendered and coerced. */
  type: 'enum' | 'number' | 'string';
  /** The option set, when the value has a named domain. The `id` is what the capability holds. */
  values?: { id: string; label: string }[];
  /** Numeric bounds for a number field, from the property's own kind and declared range. */
  range?: { min?: number; max?: number; step?: number };
  /** How many of the cards' units make one of the capability's, where they differ — see `TILE_UNITS`. */
  per?: number;
  /**
   * The option set the SET action offers, when the setter accepts fewer values than the read reports.
   *
   * A guard mode is the case: nine modes are readable, four are writable. {@link values} stays the full
   * nine, because that is what the condition and the trigger ask about and what the capability can hold;
   * the action's dropdown is this narrower set, so every option in it is one the device will accept.
   *
   * Absent in the ordinary case, where the setter takes everything the read reports and the action uses
   * {@link values} unchanged.
   */
  setValues?: { id: string; label: string }[];
  /**
   * The bound-capability field naming what THIS device accepts, for a value whose writable domain is
   * per unit — see `DEVICE_DOMAINS` in lib/capability-map.
   *
   * Every card of the value takes it — set, condition and trigger alike: the dropdown of every value
   * the scale names becomes an autocomplete the device fills in, so a robot that has no MaxPro is
   * neither offered it to set nor asked whether it reached it. Its picker is installed with the same
   * levels (`domainVariantId` in lib/capability-map), so a level left off the cards is one the
   * capability cannot hold anyway.
   */
  deviceValues?: string;
  /**
   * A narrowing of every card's device argument to devices that installed this value's own capability.
   *
   * For a value the tile shows only where the SDK described it: the cards are declared per DRIVER, so
   * without this a device that never got the control is still offered cards to drive it. See
   * {@link FILTERED_VALUES}.
   */
  filter?: string;
  /** The set-action card's id, for a writable value. */
  actionId?: string;
  /** The is-condition card's id, for a value with a named domain. */
  conditionId?: string;
  /** The becomes-trigger card's id, for a value with a named domain. */
  triggerId?: string;
}

/** {@link toggleActionId} for a value's set-action card. */
export function valueActionId(tile: Tile, capabilityId: string): string {
  return `eufy_${tile}_${capabilityId.slice(CUSTOM_PREFIX.length)}_set_value`;
}

/**
 * {@link toggleActionId} for a value's condition card.
 *
 * `_equals` whatever the value's shape, and deliberately so: a number's card asks whether it is above
 * or below a threshold rather than whether it equals one, but the id is what a Flow someone already
 * built refers to. Renaming it to suit the wording would break every Flow using it, for nothing.
 */
export function valueConditionId(tile: Tile, capabilityId: string): string {
  return `eufy_${tile}_${capabilityId.slice(CUSTOM_PREFIX.length)}_equals`;
}

/** {@link toggleActionId} for a value's becomes-trigger card. */
export function valueTriggerId(tile: Tile, capabilityId: string): string {
  return `eufy_${tile}_${capabilityId.slice(CUSTOM_PREFIX.length)}_became`;
}

/**
 * The named domain a property has, as the options of a dropdown.
 *
 * Two SDK declarations state one, and they are not interchangeable. `enumValues` is a raw → LABEL
 * map: the value stored is a number and the name is the translation, so the option id is the number
 * and its label is what the vendor calls it (`2` → `Turbo`). `decodedValues` is a set of values that
 * ARE their own names — a robot's `cleaning`/`docked`/`paused` — where the option id is the value and
 * the label is only that value made readable.
 *
 * Read off the module table, since Homey needs the cards at build time; `enumValues` reaches here
 * through the published schema and `decodedValues` off the member, which is the only place it is
 * stated. Both are the same declarations the capability file and the runtime binding are built from.
 */
function domainOf(capability: string, spec: PropertySchema): { id: string; label: string }[] | undefined {
  const labels = spec.enumValues;
  if (labels && Object.keys(labels).length) {
    return Object.entries(labels).map(([id, label]) => ({ id: String(id), label: enumLabel(capability, spec.name, String(label)) }));
  }
  const decoded = memberOf(capability, spec.name)?.decodedValues;
  if (decoded?.length) return decoded.map((v) => ({ id: String(v), label: valueLabel(capability, spec.name, String(v)) }));
  return undefined;
}

/**
 * The setter's accepted values as dropdown rows, labelled from the READ's own domain.
 *
 * The labels have to come from the read: a setter argument publishes numbers and nothing else, so a
 * dropdown built from it alone would offer "0", "1", "3", "63" where the picker beside it says "Away",
 * "Home", "Custom 1", "Disarmed". Any value the setter names that the read does not is dropped rather
 * than shown unlabelled — it would be an option nobody could interpret.
 */
function narrowedDomain(
  capability: string,
  spec: PropertySchema,
  values: { id: string; label: string }[] | undefined,
): { id: string; label: string }[] {
  const accepted = new Set(schemaSetterValues(capability, spec).map(String));
  return (values ?? []).filter((v) => accepted.has(v.id));
}

/** As much of a published `PropertySpec` as a value card is built from. */
interface PropertySchema {
  name: string;
  type: string;
  writable?: boolean;
  kind?: string;
  unit?: string;
  enumValues?: Record<number, string>;
  min?: number;
  max?: number;
}

/**
 * Every value card a tile offers, ordered by capability id so the generated file has a stable diff.
 *
 * The same gates the capability itself passes through, in the same order, because a card that
 * operates a capability the device was never given is a card that cannot run: withheld properties,
 * properties belonging to another tile, and anything Homey's own standard capabilities already cover
 * are all out. A value whose write cannot be reached by name is offered read-only rather than as a
 * control that throws — see `hasWriteRoute`.
 */
/**
 * The values whose cards are offered only on a device that has the control, as `capability.property`.
 *
 * A station's guard mode is one: its picker is installed from what the SDK describes for that unit,
 * while the cards were offered on every station — reported from the field as cards to set a mode on a
 * HomeBase S1 Pro whose tile had no mode control. Filtering on the capability keeps the two in step.
 */
const FILTERED_VALUES: ReadonlySet<string> = new Set(['arming.armingMode']);

/** Whether a value's or toggle's cards are narrowed to devices with the control — on a lock, only a video lock has the doorbell's. */
const narrowsToControl = (tile: Tile, capability: string, property: string): boolean =>
  FILTERED_VALUES.has(`${capability}.${property}`) || (tile === 'lock' && capability === 'doorbell');

export function valueCapabilitiesForTile(tile: Tile): ValueCard[] {
  const out: ValueCard[] = [];
  const seen = new Set<string>();
  for (const capability of TILE_CAPABILITIES[tile]) {
    // `properties` plus the BORROWED reads, the same two passes `tools/gen-capabilities.ts` makes.
    // A member that decodes a field out of another member's payload declares no `param` of its own and
    // so publishes no spec in the flat schema — but `describe()` publishes it as an ordinary read and
    // `capabilitiesFor` installs a capability for it. Reading only `properties` here is what left a
    // robot's filter, mop, brush and scraper hours — and every other borrowed reading in the app — as
    // a tile row with no way to ask about it in a Flow.
    for (const spec of [...ownedProperties(capability), ...borrowedProperties(capability)] as PropertySchema[]) {
      if (spec.type === 'bool') continue;
      if (isWithheld(capability, spec.name) || !isOfferedOnTile(tile, capability, spec.name)) continue;
      // A param with no typed getter never reaches a device, so a card asking about it cannot be answered.
      if (isUnexposed(capability, spec.name)) continue;
      // A standard Homey capability brings its own cards, translated into thirteen languages; ours
      // beside them would be duplicates. An `alsoCustom` property has BOTH, and the generated one is
      // where the states the standard capability cannot express live — so that one does get cards.
      const std = STANDARD[`${capability}.${spec.name}`];
      if (std && !std.alsoCustom) continue;
      // A looked-up value is a name resolved from a runtime catalog: no domain to offer as a dropdown,
      // and nothing to set. The `setEffect` card beside it is how a light effect is chosen.
      if (LOOKUPS[`${capability}.${spec.name}`]) continue;

      const values = domainOf(capability, spec);
      // A NARROWED write is still a write. It used to be treated as no write at all, which cost the
      // guard mode its only settable path: nine modes readable, four writable, and so no card at all.
      // The capability stays read-only (see `ValueCard.setValues`) and the action offers the four.
      const narrowed = schemaNarrowsWrite(capability, spec);
      const canWrite = Boolean(spec.writable) && hasWriteRoute(spec.name);
      const writable = canWrite && !narrowed;
      const setValues = canWrite && narrowed ? narrowedDomain(capability, spec, values) : undefined;
      const shape = shapeOf({ type: spec.type, writable, labels: spec.enumValues, kind: spec.kind } as never);
      if (!shape || shape.type === 'boolean') continue;
      // An enum with no options renders as neither a picker nor a card — the capability generator
      // drops it for the same reason.
      if (shape.type === 'enum' && !values?.length) continue;
      // A value earns a place here when there is a card to be made from it: a named domain gives a
      // picker, and a number gives a comparison — including a READ-ONLY one, which is most of them.
      // That is the case this used to drop: an error code, a consumable's remaining hours, a cleaned
      // area are all things a Flow wants to ask about and none of them can be written. A bare string
      // with no domain is the one shape left with nothing to offer.
      if (!values?.length && shape.type !== 'number') continue;

      const deviceValues = deviceDomainFor(capability, spec.name);

      const capabilityId = customIdFor(capability, spec.name);
      if (seen.has(capabilityId)) continue;
      seen.add(capabilityId);
      out.push({
        capabilityId,
        capability,
        property: spec.name,
        title: titleForCapability(capabilityId, spec.name),
        type: shape.type === 'enum' ? 'enum' : shape.type === 'number' ? 'number' : 'string',
        ...(values ? { values } : {}),
        ...(shape.type === 'number' ? { range: rangeFor(spec) } : {}),
        ...(TILE_UNITS[`${capability}.${spec.name}`] ? { per: TILE_UNITS[`${capability}.${spec.name}`]!.per } : {}),
        ...(setValues?.length ? { setValues } : {}),
        ...(deviceValues && values?.length ? { deviceValues } : {}),
        ...(narrowsToControl(tile, capability, spec.name) ? { filter: `capabilities=${capabilityId}` } : {}),
        ...(writable || setValues?.length ? { actionId: valueActionId(tile, capabilityId) } : {}),
        // A condition for anything comparable: equality against a named domain, or a threshold on a
        // number. A TRIGGER stays domain-only — see `valueTriggersForTile` for why a reading moving
        // by one unit is not an event.
        ...(values || shape.type === 'number' ? { conditionId: valueConditionId(tile, capabilityId) } : {}),
        ...(values ? { triggerId: valueTriggerId(tile, capabilityId) } : {}),
      });
    }
  }
  return out.sort((a, b) => a.capabilityId.localeCompare(b.capabilityId));
}

/**
 * The bounds a number field carries — the property's own, and 0-100 for a percentage.
 *
 * The same rule the capability generator applies to a slider: a percent has a known domain, and
 * anything else is left unbounded rather than given a range the device does not honour.
 */
function rangeFor(spec: PropertySchema): { min?: number; max?: number; step?: number } {
  const percent = spec.kind === 'percent' ? { min: 0, max: 100, step: 1 } : {};
  return {
    ...percent,
    ...(spec.min === undefined ? {} : { min: spec.min }),
    ...(spec.max === undefined ? {} : { max: spec.max }),
  };
}

/** The dropdown argument a value card with a named domain carries. */
export const VALUE_ARG = 'value';

/**
 * Whether a device report enters a new value, which is when a value's "became" card fires.
 *
 * Measured against the value the DEVICE last reported, not the capability's stored value. Homey commits
 * a capability as soon as its listener resolves, so a change made from Homey — a tile, an action card —
 * already holds the new value when the device confirms it, and a comparison against the capability
 * sees no change there. The device's last report is what the confirmation moved from.
 *
 * `stored` is the baseline only before this process has seen a report: a value persisted from before a
 * restart that differs from the first report is a change made while the app was down. Neither known —
 * a capability filling in for the first time — is not a change, so nothing fires.
 */
export function valueEntered(lastReported: unknown, stored: unknown, value: unknown): boolean {
  const baseline = lastReported === undefined ? stored : lastReported;
  return baseline !== null && baseline !== undefined && baseline !== value;
}

/** The value cards a tile offers, keyed by the capability they operate — memoised, per tile. */
const tileValueCards = new Map<Tile, ReadonlyMap<string, ValueCard>>();

/**
 * The value card for one capability on one tile, or `undefined` where none was generated.
 *
 * The guard the runtime fires a value trigger behind, and the same table the generator wrote from —
 * so a capability that moves on every refresh cannot reach a card that does not exist, which Homey
 * answers with "Invalid Flow Card ID" on every single change.
 */
export function valueCardFor(tile: Tile, capabilityId: string): ValueCard | undefined {
  let cards = tileValueCards.get(tile);
  if (!cards) {
    cards = new Map(valueCapabilitiesForTile(tile).map((card) => [card.capabilityId, card]));
    tileValueCards.set(tile, cards);
  }
  return cards.get(capabilityId);
}
