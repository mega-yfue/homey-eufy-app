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
import { CAPABILITY_MODULES } from '@mega-yfue/eufy-sdk';
import { TILE_CAPABILITIES, type Tile } from './routing.js';
import { STANDARD, customIdFor, isTileHidden, isWithheld, writeOnlyMembers } from './capability-map.js';
import { titleForCapability } from './titles.js';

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
 */
export function triggerIdFor(tile: string, event: string): string {
  return `eufy_${tile}_${snake(event)}`;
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
  dogDetected: 'A dog was detected',
  soundDetected: 'A sound was detected',
  cryingDetected: 'Crying was detected',
  doorbellPress: 'The doorbell was pressed',
  packageDelivered: 'A package was delivered',
  packageTaken: 'A package was taken',
  packageStranded: 'A package is still waiting',
  contactState: 'The contact opened or closed',
  lockState: 'The lock changed',
  armingModeChanged: 'The guard mode changed',
  alarm: 'The alarm went off',
  batteryLevel: 'The battery level changed',
  batteryAlert: 'The battery is low',
  cameraEnabled: 'The camera was turned on or off',
};

/**
 * Which events count as a detection, and so also fire {@link ANY_DETECTION_TRIGGER}.
 *
 * State changes (a lock turning, a battery reading, guard mode) are deliberately excluded: "something
 * was detected" should mean the camera saw something, not that a number moved.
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
 * Every event a capability emits, from the module's own inbound mappings.
 *
 * A capability declares the events it decodes in `events[].emit`; those, and only those, get a per-tile
 * trigger card. The `emits` list some modules also carry (`smart_light`'s `smartLightState`) is a
 * different thing — a whole-state sync pushed on every change, not a "when …" a Flow reaches for — and
 * is deliberately NOT a card.
 */
export function eventsOf(capability: string): string[] {
  const module = (CAPABILITY_MODULES as Readonly<Record<string, { events?: readonly { emit?: string }[] }>>)[capability];
  const emitted = (module?.events ?? []).map((e) => e.emit).filter((e): e is string => Boolean(e));
  return [...new Set(emitted)];
}

/**
 * The events a tile declares a per-event trigger card for — the SDK events its capabilities emit.
 *
 * The single source of truth for BOTH halves of the event surface: the generator writes exactly these
 * cards, and the runtime fires exactly these events (see {@link hasTriggerCard}). Ordered for a stable
 * generated diff.
 */
export function cardEventsForTile(tile: Tile): string[] {
  const events = new Set<string>();
  for (const capability of TILE_CAPABILITIES[tile] ?? []) for (const e of eventsOf(capability)) events.add(e);
  return [...events].sort();
}

interface TileTriggerCards {
  events: ReadonlySet<string>;
  anyDetection: boolean;
}

const tileTriggerCards = new Map<Tile, TileTriggerCards>();

/** The trigger cards a tile has, memoised — the module tables do not change at runtime. */
function triggerCardsFor(tile: Tile): TileTriggerCards {
  let cached = tileTriggerCards.get(tile);
  if (!cached) {
    const events = cardEventsForTile(tile);
    cached = { events: new Set(events), anyDetection: events.some(isDetection) };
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
  return triggerCardsFor(tile).events.has(event);
}

/** Whether the generic "any detection" card exists for this tile — see {@link anyDetectionIdFor}. */
export function hasAnyDetectionCard(tile: Tile): boolean {
  return triggerCardsFor(tile).anyDetection;
}

// ── actions ──

/**
 * Homey Flow card id for a callable action on one tile.
 *
 * Namespaced by tile for the same reason a trigger is: ids are unique app-wide, and a vacuum and a
 * mower both offer `startCleaning`. The SDK capability is deliberately NOT part of the id — the card
 * a user picks says what it does, not which protocol module it came from — so {@link offeredActions}
 * refuses to build a tile where two capabilities would claim the same one.
 */
export function actionIdFor(tile: string, method: string): string {
  return `eufy_${tile}_${snake(method)}`;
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
}

/** One Homey Flow-card argument, as it is written into `driver.flow.compose.json`. */
export interface FlowArg {
  name: string;
  type: 'number' | 'dropdown' | 'checkbox' | 'text' | 'autocomplete';
  title: { en: string };
  min?: number;
  max?: number;
  step?: number;
  values?: { id: string; label: { en: string } }[];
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
}

/**
 * Argument labels, where the argument's own name does not read as one.
 *
 * A FALLBACK, unlike {@link ACTION_TITLES}: the card is already gated by having a title, and an
 * unlabelled argument on an otherwise-named card is a wording problem, not a control nobody vetted.
 * Keyed `<capability>.<method>.<arg>`.
 */
const ACTION_ARG_TITLES: Readonly<Record<string, string>> = {
  'siren.trigger.seconds': 'For how long (seconds)',
  'locate.locate.on': 'Beep (uncheck to stop)',
};

/**
 * Render one published argument as a Homey Flow argument.
 *
 * Driven by the SDK's `kind` vocabulary, which is deliberately OPEN — a kind this version does not
 * model has to degrade to a text field rather than fail to build, the same fallback the SDK asks every
 * caller to write.
 */
function flowArgFor(key: string, arg: ArgSpec): FlowArg {
  const title = { en: ACTION_ARG_TITLES[key] ?? humanise(arg.name) };
  if (arg.values?.length) {
    return {
      name: arg.name,
      type: 'dropdown',
      title,
      values: arg.values.map((v) => ({ id: String(v), label: { en: arg.labels?.[String(v)] ?? String(v) } })),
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

/** The SDK value kinds that render as a number field. `enum` is not here: it renders as a dropdown. */
const NUMERIC_KINDS = new Set(['percent', 'celsius', 'dbm', 'seconds', 'hours', 'megabytes', 'degrees', 'scalar']);

/**
 * The SDK methods this app offers as Flow cards of its own, and what each is called.
 *
 * Keyed `<capability>.<method>`, and it is a GATE, not a fallback: an SDK method with no line here
 * gets no card. That is what keeps the surface to controls whose wire the SDK has confirmed and whose
 * behaviour has been read — every entry below is a `method()` member, which is the SDK's own mark for
 * "captured on real hardware"; its `writeOnly`/`unverified` siblings (`stopCleaning`,
 * `startWashingMops`, …) are not method members and can never reach here at all.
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
  // not offered beside these — it would be a fifth card doing what four already do.
  'ptz.left': { title: 'Pan left', titleFormatted: 'Pan left [[steps]] step(s)', stepped: true },
  'ptz.right': { title: 'Pan right', titleFormatted: 'Pan right [[steps]] step(s)', stepped: true },
  'ptz.up': { title: 'Tilt up', titleFormatted: 'Tilt up [[steps]] step(s)', stepped: true },
  'ptz.down': { title: 'Tilt down', titleFormatted: 'Tilt down [[steps]] step(s)', stepped: true },
  'siren.trigger': { title: 'Sound the alarm', titleFormatted: 'Sound the alarm for [[seconds]] seconds' },
  'siren.stop': { title: 'Stop the alarm' },
  'locate.locate': { title: 'Find the robot', titleFormatted: 'Find the robot: [[on]]' },
  'vacuum_clean.resumeCleaning': { title: 'Resume cleaning' },
  // Play a gallery light-effect by its catalog id. The SDK gates the write to the confirmed effect
  // family and takes a numeric `lightId` it does not publish an argument for — so the app carries its
  // own number field and passes the value straight through (see `effect`). Verified on T8L02; on any
  // other model the SDK refuses rather than send that family's captured bytes, and the card fails with
  // the SDK's own reason. There is no name domain — the catalog exists only at runtime — so the field
  // is the raw id a person reads off the eufy app's effect gallery.
  'smart_light.setEffect': {
    title: 'Play a light effect',
    titleFormatted: 'Play light effect [[effect]]',
    effect: true,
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
   * An effect action: the SDK method takes one numeric id it does not publish an argument for. Adds the
   * synthetic `effect` number field the `titleFormatted` places, and marks the offered action with
   * `rawArg: 'effect'` so the runtime passes the value straight to the method. See {@link EFFECT_ARG}.
   */
  effect?: boolean;
}

/** The repeat-count argument a {@link ACTION_TITLES} entry marked `stepped` carries. */
const STEPS_ARG: FlowArg = { name: 'steps', type: 'number', title: { en: 'How many steps' }, min: 1, max: 10, step: 1 };

/**
 * The gallery-effect argument a {@link ACTION_TITLES} entry marked `effect` carries.
 *
 * An AUTOCOMPLETE, not a number: the effect catalog exists only at runtime (fetched from eufy per
 * account), so there is no static domain to bake into the card — but the app CAN offer the live list
 * by name. The driver registers the autocomplete listener that queries the SDK's `listLightEffects`
 * (see {@link OfferedAction.autocomplete}); the run listener receives the chosen entry as an object and
 * takes its `id` (the catalog `lightId`). The user picks "Presidents Day", never a bare number.
 */
const EFFECT_ARG: FlowArg = { name: 'effect', type: 'autocomplete', title: { en: 'Effect' } };

/** The name of the repeat argument, so the generator, the runtime and a test agree on it. */
export const REPEAT_ARG = STEPS_ARG.name;

/** The name of the raw-value effect argument, so the generator, the runtime and a test agree on it. */
export const EFFECT_ARG_NAME = EFFECT_ARG.name;

/** The catalog an autocomplete argument is filled from — see {@link OfferedAction.autocomplete}. */
export type AutocompleteSource = 'lightEffects';

/**
 * Copy for a tile that shares a capability but not its vocabulary.
 *
 * A mower runs the same `vacuum_clean` module as a robot vacuum — the SDK models one clean line — but
 * "Resume cleaning" is not what a person calls sending a mower back out.
 */
const TILE_ACTION_TITLES: Readonly<Record<string, Readonly<Record<string, ActionCopy>>>> = {
  mower: {
    'vacuum_clean.resumeCleaning': { title: 'Resume mowing' },
  },
};

/** The copy for one action on one tile, or `undefined` for an action this app does not offer. */
export function actionTitleFor(tile: string, capability: string, method: string): ActionCopy | undefined {
  const key = `${capability}.${method}`;
  return TILE_ACTION_TITLES[tile]?.[key] ?? ACTION_TITLES[key];
}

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
    .map(([name, member]) => [name, [...(member.args ?? [])]]);
}

/** A `method()` member, as far as building a card from it needs. */
interface MethodMember {
  method?: unknown;
  args?: readonly ArgSpec[];
}

/** Every action card a tile offers, ordered by id so the generated file has a stable diff. */
export function offeredActions(tile: Tile): OfferedAction[] {
  const out: OfferedAction[] = [];
  const claimed = new Map<string, string>();
  for (const capability of TILE_CAPABILITIES[tile]) {
    for (const [method, args] of methodMembersOf(capability)) {
      const copy = actionTitleFor(tile, capability, method);
      if (!copy) continue;
      const id = actionIdFor(tile, method);
      const owner = claimed.get(id);
      if (owner) throw new Error(`flow action ${id}: claimed by both ${owner} and ${capability}.${method}`);
      claimed.set(id, `${capability}.${method}`);
      const methodArgs = args.map((arg) => flowArgFor(`${capability}.${method}.${arg.name}`, arg));
      out.push({
        capability,
        method,
        id,
        title: copy.title,
        ...(copy.titleFormatted ? { titleFormatted: copy.titleFormatted } : {}),
        // A stepped action appends the repeat-count argument the SDK method itself does not take; an
        // effect action supplies the whole (single) argument the SDK does not publish one for, as an
        // autocomplete filled from the live eufy catalog.
        args: copy.effect ? [EFFECT_ARG] : copy.stepped ? [...methodArgs, STEPS_ARG] : methodArgs,
        ...(copy.stepped ? { repeat: REPEAT_ARG } : {}),
        ...(copy.effect ? { rawArg: EFFECT_ARG_NAME, autocomplete: 'lightEffects' as const } : {}),
      });
    }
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
}

export const CLIENT_ACTIONS: readonly ClientAction[] = [
  /**
   * Take a snapshot — ON DEMAND, which is the whole point of it being a card.
   *
   * The Snapshot image serves the last still taken; this is what takes a new one. Homey calls an
   * image's producer whenever it renders the tile, so a producer that captured live would open a P2P
   * stream every time a dashboard drew the camera — on a battery camera, repeatedly, for nobody. The
   * old app draws the same line and for the same reason: a Flow action the user triggers.
   */
  ...(['camera', 'doorbell'] as const).map((tile) => ({
    id: actionIdFor(tile, 'snapshot'),
    method: 'snapshot' as const,
    target: 'device' as const,
    tiles: [tile],
    title: 'Take a snapshot',
    hint: 'Opens the camera briefly, takes a still, and updates its Snapshot image.',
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
];

/** The client operations one tile offers. */
export function clientActionsFor(tile: Tile): ClientAction[] {
  return CLIENT_ACTIONS.filter((a) => a.tiles.includes(tile));
}

// ── toggle capabilities (writable booleans) ──

/**
 * A writable-boolean custom capability, offered as Flow cards.
 *
 * These are the switches the device reports as settings — status LED, motion detection, the RTSP
 * publish switch, and the rest. Whether the tile shows a button for one (`hidden === false`) or keeps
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
  /** The set-action card's id. */
  actionId: string;
  /** The is-condition card's id. */
  conditionId: string;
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
  return `eufy_${tile}_${capabilityId.slice('eufy_'.length)}_set`;
}

/** {@link toggleActionId} for the condition card. */
export function toggleConditionId(tile: Tile, capabilityId: string): string {
  return `eufy_${tile}_${capabilityId.slice('eufy_'.length)}_is`;
}

/** A capability's writable-boolean properties, the ones a toggle card is built from. */
function writableBooleansOf(capability: string): string[] {
  const module = (
    CAPABILITY_MODULES as Readonly<Record<string, { properties?: readonly { name: string; type: string; writable?: boolean }[] }>>
  )[capability];
  const out: string[] = [];
  // Properties with a getter.
  for (const spec of module?.properties ?? []) {
    if (spec.type !== 'bool' || !spec.writable) continue;
    if (isWithheld(capability, spec.name)) continue;
    // A boolean that maps to a STANDARD Homey capability (`onoff`, `locked`, `volume_mute`) is left to
    // Homey's own richer, translated cards — ours beside them would be duplicates.
    const std = STANDARD[`${capability}.${spec.name}`];
    if (std && !std.alsoCustom) continue;
    out.push(spec.name);
  }
  // Write-only members have no getter, so they are absent from `properties` and need their own pass.
  for (const wo of writeOnlyMembers(capability)) {
    if (wo.read.type !== 'bool' || isWithheld(wo.capability, wo.member)) continue;
    out.push(wo.member);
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
    for (const property of writableBooleansOf(capability)) {
      const capabilityId = customIdFor(capability, property);
      if (seen.has(capabilityId)) continue;
      seen.add(capabilityId);
      out.push({
        capabilityId,
        capability,
        property,
        title: titleForCapability(capabilityId, property),
        hidden: isTileHidden(capability, property),
        actionId: toggleActionId(tile, capabilityId),
        conditionId: toggleConditionId(tile, capabilityId),
      });
    }
  }
  return out.sort((a, b) => a.capabilityId.localeCompare(b.capabilityId));
}
