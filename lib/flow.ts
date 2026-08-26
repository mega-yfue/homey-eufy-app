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
}

/**
 * The SDK methods this app offers as Flow cards, and what each is called.
 *
 * Keyed `<capability>.<method>`, and it is a GATE, not a fallback: an SDK method with no line here
 * gets no card. That is what keeps the surface to controls whose wire the SDK has confirmed and whose
 * behaviour has been read — every entry below is a `method()` member, which is the SDK's own mark for
 * "captured on real hardware"; its `writeOnly`/`unverified` siblings (`stopCleaning`,
 * `startWashingMops`, …) are not method members and can never reach here at all.
 *
 * Only NO-ARGUMENT actions belong here. A card is rendered as a plain button, and
 * `EufyDeviceBase.runAction` refuses anything whose published spec takes an argument — so an action
 * that grows one falls off the surface rather than being called wrong.
 */
export const ACTION_TITLES: Readonly<Record<string, string>> = {
  'vacuum_clean.startCleaning': 'Start cleaning',
  'vacuum_clean.pauseCleaning': 'Pause cleaning',
  'vacuum_clean.resumeCleaning': 'Resume cleaning',
  'vacuum_clean.returnToDock': 'Send to the dock',
};

/**
 * Copy for a tile that shares a capability but not its vocabulary.
 *
 * A mower runs the same `vacuum_clean` module as a robot vacuum — the SDK models one clean line — but
 * "Start cleaning" is not what a person calls sending a mower out.
 */
const TILE_ACTION_TITLES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  mower: {
    'vacuum_clean.startCleaning': 'Start mowing',
    'vacuum_clean.pauseCleaning': 'Pause mowing',
    'vacuum_clean.resumeCleaning': 'Resume mowing',
    'vacuum_clean.returnToDock': 'Send to the dock',
  },
};

/** The card title for one action on one tile, or `undefined` for an action this app does not offer. */
export function actionTitleFor(tile: string, capability: string, method: string): string | undefined {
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
function methodMembersOf(capability: string): string[] {
  const module = (CAPABILITY_MODULES as Readonly<Record<string, { members?: Record<string, unknown> }>>)[capability];
  return Object.entries(module?.members ?? {})
    .filter(([, member]) => typeof (member as { method?: unknown } | null)?.method === 'function')
    .map(([name]) => name);
}

/** Every action card a tile offers, ordered by id so the generated file has a stable diff. */
export function offeredActions(tile: Tile): OfferedAction[] {
  const out: OfferedAction[] = [];
  const claimed = new Map<string, string>();
  for (const capability of TILE_CAPABILITIES[tile]) {
    for (const method of methodMembersOf(capability)) {
      const title = actionTitleFor(tile, capability, method);
      if (!title) continue;
      const id = actionIdFor(tile, method);
      const owner = claimed.get(id);
      if (owner) throw new Error(`flow action ${id}: claimed by both ${owner} and ${capability}.${method}`);
      claimed.set(id, `${capability}.${method}`);
      out.push({ capability, method, id, title });
    }
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

/** As much of `describe()` as {@link resolveAction} reads — declared structurally so a test can pass a literal. */
export interface ActionManifest {
  details: readonly {
    capability: string;
    accessor: string;
    actions: readonly { name: string; args?: readonly unknown[] }[];
  }[];
}

/**
 * Whether a device can be asked to run one action, and where the method lives if so.
 *
 * A Flow action card exists for every device in its tile, while the method exists only on the units
 * that gave evidence for it — the SDK gates `startCleaning` on the AIoT clean line, so the same card
 * on a legacy Tuya robot has to fail with a sentence rather than a `TypeError`.
 *
 * The published spec must state the action takes NO arguments. A card is a plain button, so an action
 * that grows a required argument has to fall off the surface instead of being called with nothing —
 * and `args: []` is the SDK's own way of saying "genuinely nullary", as opposed to `undefined`, which
 * only means nobody has described the arguments yet.
 */
export function resolveAction(manifest: ActionManifest, capability: string, method: string): string | null {
  const detail = manifest.details.find((d) => d.capability === capability);
  const spec = detail?.actions.find((a) => a.name === method);
  return detail && spec?.args?.length === 0 ? detail.accessor : null;
}
