/**
 * The single source of truth for eufy → Homey capability mapping.
 *
 * The app derives a device's Homey capabilities from what the SDK says that unit actually installed,
 * never from a per-model list. Two rules, in order:
 *
 *   1. A STANDARD Homey capability where one genuinely fits. Standard capabilities get native UI,
 *      Insights history, voice control and generated Flow cards for free.
 *   2. Otherwise a generated custom capability, shaped by the property's own type and kind.
 *
 * Both rules read `device.describe().details` — the manifest built from the LIVE BOUND OBJECT, with
 * the SDK's evidence gates, provider gates and unverified-write gating already applied. The flat
 * `device.properties` schema is the wrong source: it describes what the PRODUCT can have, while
 * `details` describes what THIS unit has. A control the SDK will not honour must never reach a user.
 *
 * Keys are `<sdkCapability>.<property>` — the property's name in the SDK's flat namespace, which is
 * stable, rather than the accessor name on the capability object.
 */

import { CAPABILITY_MODULES, claimedParams, detectCapabilities } from '@mega-yfue/eufy-sdk';
import type { Capability, DeviceManifest, PropertySpec } from '@mega-yfue/eufy-sdk';
import { DETECTION_ALARM_IDS, alarmIdsForEvents } from './detection.js';
import { stationsOf } from './faces.js';
import type { Tile } from './routing.js';
import { acceptedIds } from './value-domain.js';
import { CATALOG_GATED, PRODUCT_OPTION_DATA } from './product-options.generated.js';

/**
 * What this app needs of a `ReadDescriptor` from `describe().details[].reads[]`.
 *
 * Declared structurally rather than imported: the SDK does not re-export the type from its barrel,
 * and naming only the fields actually read keeps a test able to pass a literal.
 */
export interface Read {
  /**
   * The getter's name on the capability object (`dev.arming()?.mode` → `mode`).
   *
   * Kept beside {@link property} because the two differ, and the difference matters: a setter's
   * `reflects` names the ACCESSOR, so this is the key that joins a read to the action that writes it.
   */
  accessor?: string;
  property: string;
  type: 'bool' | 'number' | 'string' | 'enum' | string;
  writable: boolean;
  kind?: string;
  unit?: string;
  values?: readonly (string | number)[];
  labels?: Readonly<Record<string, string>>;
  description?: string;
}

/**
 * One action published on a capability, as far as this app reads it.
 *
 * `args` is the whole of what matters here. `[]` is the SDK's own way of saying "genuinely takes
 * nothing"; `undefined` means nobody has described the arguments yet, which is a different promise —
 * so only the first is treated as callable.
 */
export interface ActionRef {
  name: string;
  args?: readonly ActionArgRef[];
  /** For a setter, the read ACCESSOR whose value it changes — see {@link Read.accessor}. */
  reflects?: string;
}

/** One published argument of an action — enough to render a control for it and to fill it in. */
export interface ActionArgRef {
  name?: string;
  optional?: boolean;
  values?: readonly (string | number)[];
}

/**
 * The options of an SDK-published method argument whose domain the SDK states only in words, keyed
 * `<capability>.<method>.<argument>`, so a card can offer them as a dropdown.
 *
 * `siren.trigger(types)` and `siren.stop(types?)` take "one alarm type the device lists, or a list of them:
 * 0 sound, 1 light, 2 sound and light, 3 HomeBase sound", published as an `enum` argument with no `values`.
 */
export const ARG_DOMAINS: Readonly<
  Record<string, { values: readonly number[]; labels: Readonly<Record<string, string>>; required?: false }>
> = {
  'siren.trigger.types': {
    values: [0, 1, 2, 3],
    labels: { 0: 'Sound', 1: 'Light', 2: 'Sound and light', 3: 'HomeBase siren' },
    // The Flow migration script writes the card without it; {@link alarmTypes} fills it in.
    required: false,
  },
};

/** `args` with each one's {@link ARG_DOMAINS} options where the SDK published none. */
export function withArgDomains<A extends { name?: string; values?: readonly (string | number)[] }>(
  capability: string,
  method: string,
  args: readonly A[],
): A[] {
  return args.map((arg) => {
    const domain = arg.values?.length ? undefined : ARG_DOMAINS[`${capability}.${method}.${arg.name}`];
    return domain ? { ...arg, ...domain } : arg;
  });
}

/** One capability's slice of a device manifest, as far as this app reads it. */
export interface Detail {
  capability: Capability | string;
  /** The fluent accessor the capability is reached under: `dev[accessor]()`. */
  accessor?: string;
  reads?: readonly Read[];
  actions?: readonly ActionRef[];
  /** Semantic event names this capability emits on this device. See lib/detection.ts. */
  events?: readonly string[];
}

/** As much of `describe()` as {@link resolveAction} reads. */
export interface ActionManifest {
  details: readonly Detail[];
}

/**
 * The actions on one capability this app is willing to call: installed, and taking no arguments.
 *
 * A Homey control that stands for an action — a Flow card, a picker value — carries no arguments of
 * its own, so an action that takes one has to fall off the surface rather than be called with
 * nothing. One rule, in one place, for both the cards and the pickers.
 */
export function callableActions(detail: Pick<Detail, 'actions'>): Set<string> {
  return new Set(
    (detail.actions ?? []).filter((a) => a.args?.length === 0).map((a) => a.name),
  );
}

/**
 * Every action name the capability INSTALLED on this device, whatever its arity.
 *
 * Wider than {@link callableActions} on purpose, and used only where the app supplies the argument
 * itself: a runtime-catalog selector takes the catalog id, which the SDK publishes no argument spec
 * for (`args` is `undefined`, not `[]`, so a nullary test correctly excludes it) because the domain
 * exists only at runtime. The app has the value — it is what the picker was moved to — so the test
 * that matters is whether the verb is installed at all. See {@link LOOKUPS} and `runRawArg`.
 */
export function declaredActions(detail: Pick<Detail, 'actions'>): Set<string> {
  return new Set((detail.actions ?? []).map((a) => a.name));
}

/**
 * Whether a setter accepts FEWER values than its read reports.
 *
 * The SDK states both domains, and for one member they differ: a station REPORTS nine guard modes and
 * ACCEPTS three, because only three writes were ever captured leaving the vendor's app. A Homey enum
 * capability has one domain for both directions, so the two cannot both be honoured — and the read
 * domain has to win, since a station sitting in `schedule` must still render.
 *
 * Which makes the narrowed capability READ-ONLY: it is a display, and the write goes through the
 * standard capability beside it (`homealarm_state` covers exactly the three settable modes). A
 * narrowed enum with no standard counterpart would need a Flow action card instead; there is none
 * today, and this is where to look when there is.
 */
export function narrowsWrite(
  readValues: readonly (string | number)[] | undefined,
  writeValues: readonly (string | number)[] | undefined,
): boolean {
  if (!readValues?.length || !writeValues?.length) return false;
  return readValues.some((v) => !writeValues.includes(v));
}

/**
 * The values a read's SETTER accepts, from a manifest. Empty when it declares none.
 *
 * Read off the action that `reflects` this getter, which is the same place {@link writeIsNarrowed} looks
 * — so the question "is the write narrower" and the answer "narrower to what" cannot disagree.
 */
export function setterValues(
  detail: Pick<Detail, 'actions'>,
  read: Pick<Read, 'accessor'>,
): readonly (string | number)[] {
  const setter = detail.actions?.find((a) => a.reflects === read.accessor);
  return setter?.args?.[0]?.values ?? [];
}

/** {@link narrowsWrite}, answered from a manifest: the setter is found by `reflects`. */
export function writeIsNarrowed(detail: Pick<Detail, 'actions'>, read: Pick<Read, 'accessor' | 'values'>): boolean {
  if (!read.accessor) return false;
  const setter = detail.actions?.find((a) => a.reflects === read.accessor);
  return narrowsWrite(read.values, setter?.args?.[0]?.values);
}

/**
 * Whether a device can be asked to run one action, and where the method lives if so.
 *
 * A Flow action card exists for every device in its tile, while the method exists only on the units
 * that gave evidence for it — the SDK gates `startCleaning` on the AIoT clean line, so the same card
 * on a legacy Tuya robot has to fail with a sentence rather than a `TypeError`.
 */
export function resolveAction(
  manifest: ActionManifest,
  capability: string,
  method: string,
): { accessor: string; args: readonly ActionArgRef[] } | null {
  const detail = manifest.details.find((d) => d.capability === capability);
  const action = detail?.actions?.find((a) => a.name === method);
  // Args must be STATED. `[]` is the SDK saying "genuinely takes nothing"; `undefined` means nobody
  // has described them yet, which is a different promise and not one a control can be built on.
  if (!detail || !action?.args) return null;
  // And the object has to be REACHABLE. A capability whose whole surface is inbound events names no
  // accessor — it is described for its detections alone — so it can carry no callable action, and a
  // caller must not be handed a name there is nothing behind.
  if (detail.accessor === undefined) return null;
  return { accessor: detail.accessor, args: withArgDomains(capability, method, action.args) };
}

/**
 * The positional arguments to call an action with, from the values a Flow card collected.
 *
 * Positional because that is what the published list is: the SDK states the arguments in the order
 * the method takes them. An argument the card did not fill in is `undefined`, which is only allowed
 * where the SDK marked it optional — a required one missing means the card and the device disagree
 * about the method, and calling anyway would send a wrong frame to real hardware.
 */
export function actionArguments(
  args: readonly ActionArgRef[],
  values: Readonly<Record<string, unknown>>,
): unknown[] | null {
  const out: unknown[] = [];
  for (const arg of args) {
    const value = arg.name === undefined ? undefined : values[arg.name];
    if (value === undefined) {
      if (!arg.optional) return null;
      break; // nothing after an omitted optional can be positioned
    }
    // A dropdown hands back its option id as a STRING; a numeric domain wants the number back.
    const numeric = arg.values?.length && arg.values.every((v) => typeof v === 'number');
    out.push(!numeric ? value : Array.isArray(value) ? value.map(Number) : Number(value));
  }
  return out;
}

/**
 * The alarm types "Stop the alarm" closes. `siren.stop` takes the types its trigger sounded — a camera
 * refuses a stop that names none — and the card has no field for them: the ones this device last
 * sounded, else every type it lists.
 */
export function stopAlarmTypes(sounded: unknown, args: readonly ActionArgRef[]): unknown {
  return sounded ?? args.find((a) => a.name === 'types')?.values;
}

/**
 * The alarm types "Sound the alarm" sends. A HomeBase lists every type but takes only its own siren (3), or
 * the one type it has, so whatever an older card saved is ignored there. Elsewhere it is the card's choice,
 * else the first type the device lists.
 */
export function alarmTypes(tile: Tile, chosen: unknown, args: readonly ActionArgRef[]): unknown {
  const listed = args.find((a) => a.name === 'types')?.values;
  if (tile === 'station') return listed?.includes(3) ? 3 : listed?.[0];
  return chosen ?? listed?.[0];
}

/** How long one `siren.trigger` sounds: the 30 s eufy's own alarm frame states, the only duration it sends. */
export const ALARM_SECONDS = 30;

/**
 * What follows a `siren.trigger` asked to sound for `seconds`, or `undefined` where the alarm's own 30 s is
 * the answer. The device takes no duration, so the app times it: a shorter alarm is stopped early, a
 * longer one is sounded again as its 30 s run out, for what is left.
 *
 * shortcut: sounds again exactly as the 30 s end, which may leave a short gap; overlap the two once a
 * camera has shown which sounds better.
 */
export function alarmNext(
  seconds: unknown,
): { afterMs: number; then: 'stop' } | { afterMs: number; then: 'trigger'; seconds: number } | undefined {
  const n = Number(seconds);
  if (!(n > 0) || n === ALARM_SECONDS) return undefined;
  return n < ALARM_SECONDS
    ? { afterMs: n * 1000, then: 'stop' }
    : { afterMs: ALARM_SECONDS * 1000, then: 'trigger', seconds: n - ALARM_SECONDS };
}

/** A mapping-table entry: the Homey capability, and how values cross the boundary. */
export interface StandardEntry {
  id: string;
  writable?: boolean;
  read?: (value: never) => unknown;
  write?: (value: never) => unknown;
  /**
   * Also generate the custom capability, beside the standard one.
   *
   * For a property whose domain is WIDER than the Homey capability it maps to. Guard mode has six
   * eufy modes and Homey has three; a vacuum reports `returning` and `error`, which
   * `vacuumcleaner_state` cannot express. Mapping what fits and dropping the rest would leave those
   * states invisible, and flattening them into a neighbouring value would report the device as doing
   * something it is not — so both are installed: the standard one for Flows and voice, the generated
   * one for the truth.
   */
  alsoCustom?: boolean;
  /**
   * A write on this capability is a COMMAND, not a property write.
   *
   * Some Homey capabilities are a state you SET and the device obeys; a robot's is a state it
   * REPORTS, and the way to change it is to tell the robot to do something. `vacuumcleaner_state` is
   * the case: writing `cleaning` is not a value the device stores, it is `startCleaning`.
   *
   * Which methods a given unit actually installed decides whether the control is writable at all, so
   * the entry names its whole method set rather than only the resolver — see {@link CommandEntry}.
   */
  command?: CommandEntry;
}

/** How a Homey value on a command capability is turned into an SDK method call. */
export interface CommandEntry {
  /**
   * Every method {@link pick} can name.
   *
   * The control is offered only where the device installed at least one of them, so this set is what
   * keeps a picker that cannot move anything off a robot the SDK has not confirmed the verbs for.
   */
  methods: readonly string[];
  /**
   * The methods that would bring `value` about, best first.
   *
   * A LIST rather than one name because the best verb can be unavailable: a paused robot should
   * resume rather than start a fresh run, but `resumeCleaning` is not installed everywhere, and
   * starting again is a fair second choice. The caller takes the first the device has.
   *
   * @param value the Homey capability value being written
   * @param current the device's current value for the same SDK property
   */
  pick: (value: string, current: unknown) => readonly string[];
}

/**
 * A member the device never reports back: settable, with nothing to read.
 *
 * These are invisible to everything else in this file, because everything else starts from
 * `details[].reads[]`. A member with no getter produces no `ReadDescriptor` — and it is absent from
 * the SDK's flat `properties` schema too — so it exists only as a setter in `details[].actions[]`.
 * The wire-verified ones include the HomeBase prompt volume and the doorbell chime volume; the rest are
 * `unverified`, and the SDK installs no setter for those at all, so they can never reach a device.
 *
 * They are rendered as ordinary capabilities rather than Flow cards: a volume wants to be a slider on
 * the device, not a card you have to build a Flow to use. The value shown is the last one written
 * THROUGH HOMEY — Homey stores it when the write succeeds — which is right until someone changes it
 * in the eufy app. There is no reading it back to find out; that is what write-only means.
 */
export interface WriteOnlyMember {
  capability: string;
  /** The member's own name (`promptVolume`), which stands in for a property name it does not have. */
  member: string;
  /** The setter on the bound object. Its presence in `actions[]` is how a device says it has this. */
  setter: string;
  /** The setter's first argument name — how `runAction` positions the value. */
  arg: string;
  /** The member rendered as a read, so it goes through the same shaping as everything else. */
  read: Read;
  /** The same member as a `PropertySpec`, for the capability-file generator. */
  spec: PropertySpec;
}

/**
 * The write-only members one capability declares, in table order.
 *
 * Read from the module table rather than a device, because Homey needs the capability files to exist
 * at build time. Whether a given unit installed the setter is decided against `actions[]` at bind
 * time — see {@link capabilitiesFor}.
 */
/**
 * A control the device can be DRIVEN on but not READ — the standard capability it maps to, and the
 * setter that reaches it.
 *
 * Distinct from {@link writeOnlyMembers}, which is for a member the SDK declares `writeOnly` because
 * the device never reports it BY DESIGN. This is the other case: an ordinary member with a real getter,
 * whose getter this particular unit did not earn. The SDK gates a read on the device having actually
 * reported the param behind it, and gates the SETTER separately — so a camera whose cloud record
 * carries neither 1035 nor its 2001 alias gets `setEnabled` and no `enabled`, and the reads loop,
 * which is all `onoff` ever came from, sees nothing at all.
 *
 * That cost people the control outright. The write is the better-evidenced half here — the SDK has it
 * confirmed against the vendor app's own frames across four device types and both topologies — so a
 * device that can be switched should offer the switch.
 *
 * Narrow on purpose. Only members this app ALREADY maps to a standard capability marked `writable`
 * qualify, so the {@link STANDARD} table is the allowlist and this can never invent a control the app
 * had no mapping for. `unverified` is excluded for the same reason the write-only path excludes it: the
 * SDK installs no setter for a wire it has not captured.
 */
export function drivableWithoutRead(capability: string): DrivableMember[] {
  const members = (CAPABILITY_MODULES as Readonly<Record<string, { members?: Record<string, RawMember> }>>)[capability]
    ?.members;
  const out: DrivableMember[] = [];
  for (const [member, m] of Object.entries(members ?? {})) {
    if (!m?.write || m.writeOnly || m.unverified || m.unexposed || !m.type) continue;
    const property = m.property ?? member;
    const standard = STANDARD[`${capability}.${property}`];
    // Two allowlists, and a member needs one of them: a standard capability marked `writable`, or an
    // explicit line in `DRIVEN_WITHOUT_READ` for a generated one. Neither can be inferred.
    const driven = DRIVEN_WITHOUT_READ.has(`${capability}.${member}`);
    if (!standard?.writable && !driven) continue;
    // `values`/`labels` as well as the type: they are what decide an enum shape (see `shapeOf`), and a
    // generated picker described without them would be built as a slider and written as a number.
    const values = m.enumValues && Object.keys(m.enumValues).map(Number);
    out.push({
      capability,
      property,
      id: standard?.writable ? standard.id : customIdFor(capability, property),
      standard: Boolean(standard?.writable),
      ...(standard?.writable
        ? {}
        : { read: { property, type: m.type, writable: true, kind: m.kind, unit: m.unit, values, labels: m.enumValues } }),
      // `writeAs` where the member renames its setter, else the SDK's own `set<Member>` convention.
      setter: m.writeAs ?? `set${member[0]!.toUpperCase()}${member.slice(1)}`,
      arg: member,
    });
  }
  return out;
}

/**
 * Every event a capability emits, from the module's own inbound mappings.
 *
 * A capability declares the events it decodes in `events[].emit`; those, and only those, get a per-tile
 * trigger card. The `emits` list some modules also carry (`smart_light`'s `smartLightState`) is a
 * different thing — a whole-state sync pushed on every change, not a "when …" a Flow reaches for — and
 * is deliberately NOT a card.
 *
 * A member's `observation.event` is one too: the event the SDK raises when that member's reported value
 * changes. The guard mode's `armingModeChanged` is raised this way, from the station's reported 1224,
 * rather than decoded from a push.
 *
 * The module's DECLARATION, not this device's evidence — `describe().details[].events` is the
 * per-device answer and is what {@link capabilitiesFor} reads first. This is the fallback for the one
 * case that answer cannot cover: a capability that binds no surface at all, and so is described by
 * nothing. See the surface-less block in {@link capabilitiesFor}.
 */
export function eventsOf(capability: string): string[] {
  const module = (
    CAPABILITY_MODULES as Readonly<
      Record<string, { events?: readonly { emit?: string }[]; members?: Record<string, { observation?: { event?: string } }> }>
    >
  )[capability];
  const emitted = (module?.events ?? []).map((e) => e.emit);
  const observed = Object.values(module?.members ?? {}).map((m) => m?.observation?.event);
  return [...new Set([...emitted, ...observed].filter((e): e is string => Boolean(e)))];
}

export function writeOnlyMembers(capability: string): WriteOnlyMember[] {
  const members = (CAPABILITY_MODULES as Readonly<Record<string, { members?: Record<string, RawMember> }>>)[capability]
    ?.members;
  const out: WriteOnlyMember[] = [];
  for (const [member, m] of Object.entries(members ?? {})) {
    // `unverified` is the SDK's mark for a wire it has not captured, and it installs NO setter for
    // one — an AIoT write is fire-and-forget, so a wrong frame looks exactly like success. Mirrored
    // here so the generator does not write capability files nothing can ever bind to: 23 of the 29
    // write-only members are unverified, most of them the vacuum's uncaptured ModeCtrl verbs.
    if (!m?.writeOnly || m.unverified || !m.type) continue;
    const values = m.enumValues && Object.keys(m.enumValues).map(Number);
    out.push({
      capability,
      member,
      // `writeAs` where the member renames its setter, else the SDK's own `set<Member>` convention.
      setter: m.writeAs ?? `set${member[0]!.toUpperCase()}${member.slice(1)}`,
      arg: member,
      // `labels` as well as `values`: it is what decides an enum shape (see `shapeOf`), and a member
      // described here without it would be generated as a picker and bound as a slider.
      read: {
        accessor: member,
        property: member,
        type: m.type,
        writable: true,
        kind: m.kind,
        unit: m.unit,
        values,
        labels: m.enumValues && Object.fromEntries(Object.entries(m.enumValues)),
      },
      spec: { name: member, type: m.type, writable: true, kind: m.kind, unit: m.unit, enumValues: m.enumValues },
    } as WriteOnlyMember);
  }
  return out;
}

/**
 * The `PropertySpec`s a capability's reads have and its flat schema does not.
 *
 * The SDK's `properties` is one entry per STORED property, so a member that decodes a field out of
 * ANOTHER member's payload and declares no `param` of its own publishes no spec there — the owner's
 * spec is the stored property. `describe().details[].reads[]` publishes it regardless, because it is
 * a getter a caller can read, and {@link capabilitiesFor} therefore installs a capability for it.
 *
 * So the generator needs them from here, or the id has no definition and `addCapability` answers
 * `Invalid Capability` with a 404 — and since Homey validates a device's whole capability array on
 * every call, one missing definition fails every add and every remove on that device.
 *
 * Read from the module table rather than a device, because Homey needs the capability files to exist
 * at build time. Whether a given unit installed the getter is the SDK's decision against the OWNER's
 * evidence at bind time, and reaches this app as a `ReadDescriptor` like any other.
 *
 * Projected as the SDK's own `readDescriptor` projects it: a decode IS the value handed over, so
 * `decodedKind` wins over the stored payload's kind.
 */
export function borrowedProperties(capability: string): PropertySpec[] {
  const members = (CAPABILITY_MODULES as Readonly<Record<string, { members?: Record<string, RawMember> }>>)[capability]
    ?.members;
  const out: PropertySpec[] = [];
  for (const [member, m] of Object.entries(members ?? {})) {
    if (!m?.type || m.param !== undefined || m.writeOnly || m.unexposed) continue;
    out.push({
      name: m.property ?? member,
      type: m.type,
      // A borrower carries no `write` — the SDK refuses one on a member with no wire of its own — so
      // it is writable only where the SDK says the write lives on another member of the same name.
      writable: m.write !== undefined || m.writtenElsewhere === true,
      kind: m.decodedKind ?? m.kind,
      unit: m.unit,
      enumValues: m.enumValues,
    } as PropertySpec);
  }
  return out;
}

/**
 * A capability's flat-schema `PropertySpec`s, each carrying the kind its GETTER answers.
 *
 * The flat schema describes the STORED property, so a member that decodes its stored payload publishes
 * the payload's kind there — none at all, for a config blob. `describe().details[].reads[]` publishes
 * `decodedKind` instead, and {@link shapeOf} decides the shape from it, so the build-time generators read
 * the same kind here or the capability file and the runtime binding disagree about one property.
 * `motion.snoozeTime` is the case: the device reports the whole snooze config, the getter answers its
 * duration in seconds.
 */
export function ownedProperties(capability: string): PropertySpec[] {
  const module = (
    CAPABILITY_MODULES as Readonly<
      Record<string, { properties?: readonly PropertySpec[]; members?: Record<string, RawMember> }>
    >
  )[capability];
  return (module?.properties ?? []).map((spec) => {
    const decodedKind = module?.members?.[spec.name]?.decodedKind;
    const typed = decodedKind ? ({ ...spec, kind: decodedKind } as PropertySpec) : spec;
    const options = PRODUCT_OPTIONS[`${capability}.${spec.name}`];
    return options ? ({ ...typed, type: 'enum', enumValues: options } as PropertySpec) : typed;
  });
}

/** A per-product property's whole domain and the option lists its products state. */
interface ProductDomain {
  readonly options: Readonly<Record<number, string>>;
  readonly sets: readonly { readonly values: readonly number[]; readonly labels: Readonly<Record<number, string>> }[];
}

/** The per-product properties' domains, generated at build time from the SDK's thing catalog. */
const PRODUCT_DOMAINS: ReadonlyMap<string, ProductDomain> = new Map(Object.entries(PRODUCT_OPTION_DATA));

/**
 * The options of a property whose domain the SDK resolves per product, from that product's thing
 * description: every option any product lists, keyed by the app's own UI value, which is what the SDK reads
 * and writes, under the label a picker shows (a product's text label where the most common one is a key).
 *
 * Homey draws a picker from its capability DEFINITION, which is written at build time and shared by
 * every device, so a per-product domain has no file to land in. This is the base definition's domain; a
 * device is given the variant naming exactly its own ({@link productVariantId}). Generated from the SDK's
 * thing catalog by `tools/gen-product-options.ts`.
 */
export const PRODUCT_OPTIONS: Readonly<Record<string, Readonly<Record<number, string>>>> = Object.fromEntries(
  [...PRODUCT_DOMAINS].map(([key, domain]) => [key, domain.options]),
);

/**
 * The narrowed definitions of a {@link PRODUCT_OPTIONS} property: one per option set a product lists, other
 * than the whole domain, each with the labels the products listing exactly that set give its values.
 */
export function productVariants(
  capability: string,
  property: string,
): { id: string; values: readonly number[]; labels: Readonly<Record<number, string>> }[] {
  const domain = PRODUCT_DOMAINS.get(`${capability}.${property}`);
  if (!domain) return [];
  const all = Object.keys(domain.options).length;
  const base = customIdFor(capability, property);
  return domain.sets
    .filter((set) => set.values.length < all)
    .map((set) => ({ id: variantIdFor(base, set.values.map(String)), values: set.values, labels: set.labels }));
}

/**
 * The capability a {@link PRODUCT_OPTIONS} read is installed under: the variant naming exactly the options
 * this device's description lists (`domain`, the read's labelled values); else the smallest variant naming
 * all of them, which a description the catalog has not seen can need; else the base, whose picker names every
 * option any product has. A device listing every option is given the base, and that is a match. `exact`
 * says whether the device's own list was found.
 */
export function productVariant(
  capability: string,
  property: string,
  domain: readonly string[],
): { id: string; exact: boolean } {
  const wanted = [...new Set(domain.map(Number))].sort((a, b) => a - b);
  const all = Object.keys(PRODUCT_DOMAINS.get(`${capability}.${property}`)?.options ?? {}).map(Number);
  if (wanted.length && wanted.join(',') === all.sort((a, b) => a - b).join(',')) {
    return { id: customIdFor(capability, property), exact: true };
  }
  const variants = productVariants(capability, property);
  const match = variants.find((v) => v.values.join(',') === wanted.join(','));
  if (match) return { id: match.id, exact: true };
  const covering = variants
    .filter((v) => wanted.length && wanted.every((w) => v.values.includes(w)))
    .sort((a, b) => a.values.length - b.values.length)[0];
  return { id: covering?.id ?? customIdFor(capability, property), exact: false };
}

/** The id {@link productVariant} installs. */
export function productVariantId(capability: string, property: string, domain: readonly string[]): string {
  return productVariant(capability, property, domain).id;
}

/** The guard-mode property, keyed as the tables above key it. */
export const HOUSE_MODE_KEY = 'arming.armingMode';

/**
 * The house mode a guard-mode value sets, or `undefined` for one a house cannot be set to.
 *
 * The SDK writes guard mode for a whole house (`setHouseMode`), as eufy's app does, and a house takes
 * away, home or disarmed only: the station's other modes (schedule, the custom ones, geofence) are ones
 * it can REPORT and the house cannot be set to. Named by the SDK's own label for the value.
 */
export function houseModeOf(value: unknown): 'away' | 'home' | 'disarmed' | undefined {
  const labels = (
    CAPABILITY_MODULES as Readonly<Record<string, { members?: Record<string, { enumValues?: Record<number, string> }> }>>
  ).arming?.members?.mode?.enumValues;
  const label = labels?.[Number(value)];
  return label === 'away' || label === 'home' || label === 'disarmed' ? label : undefined;
}

/** A member as read off the SDK's table — only the fields this file renders from. */
/** A member with a setter but no getter on this unit — see {@link drivableWithoutRead}. */
interface DrivableMember {
  capability: string;
  property: string;
  id: string;
  setter: string;
  arg: string;
  /** Whether {@link id} is one of Homey's own capabilities or one this app generates. */
  standard: boolean;
  /**
   * The member rendered as a read, so a generated capability goes through the same shaping and coercion
   * as everything else. Absent for a standard id, whose transforms are the {@link STANDARD} entry's.
   */
  read?: Read;
}

/**
 * Members whose GENERATED capability installs on the setter alone, without waiting for the read.
 *
 * The narrow escape hatch beside {@link STANDARD}, which is {@link drivableWithoutRead}'s allowlist for
 * everything else. A generated capability normally waits for the read's evidence, and that gating is
 * deliberate — most of these reads are the only thing that says the device has the feature at all.
 *
 * `arming.mode` is the exception because the two halves disagree about one device. The SDK gates the
 * guard-mode READ on the station having reported param 1224, and installs `setMode` unconditionally; the
 * `arming` capability itself is claimed by the station CODEC rather than by that param. So a HomeBase
 * whose cloud record has not carried 1224 yet is a station that can be armed and shows nothing to arm it
 * with — and which stations those are comes down to when an account's record was last refreshed, so the
 * control appeared for some people and not others. `siren.alarmVolume` is the same: a HomeBase that has not
 * reported param 1235 still takes a volume. `light.isOn` is the spotlight: the SDK installs its setter from
 * the product's own settings bundle, so a camera that has not reported the switch still has a lamp to
 * turn on. Keyed `<capability>.<member>`, one line per decision.
 */
const DRIVEN_WITHOUT_READ: ReadonlySet<string> = new Set(['arming.mode', 'light.isOn', 'siren.alarmVolume']);

interface RawMember {
  type?: string;
  kind?: string;
  unit?: string;
  writeOnly?: true;
  unexposed?: true;
  unverified?: true;
  writeAs?: string;
  write?: unknown;
  writtenElsewhere?: boolean;
  property?: string;
  param?: number;
  decodedKind?: string;
  enumValues?: Record<number, string>;
}

/**
 * Property names some capability module can actually WRITE, computed once from the module tables.
 *
 * The SDK's `writable` flag on a read means "a setter exists" — and for a `writtenElsewhere` member it
 * deliberately means the setter lives on ANOTHER member, which may be a plain write under the same
 * property name (a doorbell's `ringtoneVolume` is written by `audio`'s own member of that name) or a
 * METHOD with its own signature (`rtsp.setRecordingMode` sends two frames; `locate.locate()` takes an
 * optional argument). This app writes through `setProperty`, which resolves a NAME against the modules'
 * `write` lambdas — so the first kind works and the second cannot: `buildCommand` finds no recipe and
 * the SDK throws `CapabilityNotSupportedError`.
 *
 * That is the difference between a control and a control-shaped error. `locate.locating` shipped as a
 * "Turn Locating on or off" Flow card beside "Find the robot", the card the same wire really is, and
 * every run of it failed. So a read is treated as writable only where a name-resolvable write exists.
 */
const WRITE_ROUTES: ReadonlySet<string> = (() => {
  const routes = new Set<string>();
  for (const module of Object.values(
    CAPABILITY_MODULES as Readonly<Record<string, { members?: Record<string, RawMember> }>>,
  )) {
    for (const [name, member] of Object.entries(module.members ?? {})) {
      // `unverified` is the SDK's mark for a wire it has not captured; it installs no setter for one,
      // and the intent path throws rather than send it. Not a route.
      if (!member?.type || !member.write || member.unverified) continue;
      routes.add(member.property ?? name);
    }
  }
  return routes;
})();

/** Whether `setProperty` can reach this property name at all. See {@link WRITE_ROUTES}. */
export function hasWriteRoute(property: string): boolean {
  return WRITE_ROUTES.has(property);
}

/**
 * The member a property is published from — `property` when it names one, else the member's own key.
 *
 * Needed wherever the published `PropertySpec` is not enough: it states the READ domain only, while the
 * setter's own domain, and a decoded one the schema cannot express, live on the member.
 */
export function memberOf(capability: string, property: string): MemberTableEntry | undefined {
  const members = (
    CAPABILITY_MODULES as Readonly<Record<string, { members?: Record<string, MemberTableEntry> }>>
  )[capability]?.members;
  return Object.entries(members ?? {}).find(([name, m]) => (m?.property ?? name) === property)?.[1];
}

/** A member as the tables above and the Flow generator read it. */
export interface MemberTableEntry {
  property?: string;
  /** The domain the getter ANSWERS, where a decode makes it something the schema cannot state. */
  decodedValues?: readonly (string | number)[];
  /** The setter's published arguments — its first one carries the domain the WRITE accepts. */
  args?: readonly { values?: readonly (string | number)[] }[];
  /** No typed getter: the schema names the param, the bound device never answers it. See {@link isUnexposed}. */
  unexposed?: true;
}

/**
 * Whether the SDK names this property in its schema but installs NO getter for it.
 *
 * An `unexposed` member is a param the device does report and the SDK will not put a name to: its value
 * space is not evidenced, so it stays reachable through `getProperty` and out of the typed surface. The
 * app's generators read the flat `properties` schema, which is the wider of the two lists — so without
 * this they build a capability and Flow cards for a read that `describe()` will never report and
 * `capabilitiesFor` will never install: a row no device fills in and a question no Flow can answer.
 *
 * The SDK's own gate, not a judgement of ours — {@link isWithheld} is where this app's judgements live.
 * A member the SDK later evidences enough to expose arrives here on its own.
 */
export function isUnexposed(capability: string, property: string): boolean {
  return memberOf(capability, property)?.unexposed === true;
}

/**
 * Whether this property's setter accepts fewer values than its read reports. See {@link narrowsWrite}.
 *
 * The schema-side counterpart of {@link writeIsNarrowed}, which answers the same question from a live
 * manifest. Both generators need it before any device exists.
 */
export function schemaNarrowsWrite(capability: string, spec: Pick<PropertySpec, 'name' | 'enumValues'>): boolean {
  const readValues = Object.keys(spec.enumValues ?? {}).map(Number);
  return narrowsWrite(readValues, schemaSetterValues(capability, spec));
}

/**
 * The values a property's setter accepts, from the SCHEMA — the generators' half of {@link setterValues}.
 *
 * Both read the member's first argument, so the narrowed domain a card offers is the one the SDK will
 * actually accept rather than a second list that has to be kept in step.
 */
export function schemaSetterValues(
  capability: string,
  spec: Pick<PropertySpec, 'name'>,
): readonly (string | number)[] {
  return memberOf(capability, spec.name)?.args?.[0]?.values ?? [];
}

/**
 * The getter a binding's value is read through, where the manifest names one.
 *
 * Both halves or neither: a getter reached on nothing is not a getter, and a binding holding only
 * one of them would read as "there is a getter" while {@link readValue} could not call it.
 */
function boundRead(detail: Detail, read: Read): { boundAs: string; accessor: string } | undefined {
  return detail.accessor && read.accessor ? { boundAs: detail.accessor, accessor: read.accessor } : undefined;
}

/**
 * One binding's current value, read the way the SDK hands that value over.
 *
 * Through the BOUND GETTER wherever the manifest names one. The flat property namespace
 * (`getProperties()`) is the SDK's own untyped escape hatch and answers the value as STORED, while
 * the getter is where a member's `decode` runs — and for a decoding member those are two different
 * values. A doorbell keeps the live-view quality and the encoding flag in ONE integer, so a stored 5
 * means "Auto, and high compression": published flat it reached an enum capability whose domain is
 * 0–3 and Homey rejected it, while the encoding half — a borrowed read, with no entry of its own in
 * the flat namespace — never published at all. Both are the same getter, read correctly.
 *
 * The flat read stays as the fallback, for a binding with no getter behind it: a write-only member
 * has none by definition.
 *
 * `bound` is a function rather than the map of bound objects, because reaching one is the device's
 * own `dev[accessor]()` call and this module stays framework-thin.
 */
export function readValue(
  binding: Pick<Binding, 'boundAs' | 'accessor' | 'property'>,
  bound: (accessor: string) => Readonly<Record<string, unknown>> | undefined,
  values: Readonly<Record<string, { value: unknown } | undefined>>,
): unknown {
  if (binding.boundAs && binding.accessor) {
    // A capability that is not bound has no value to answer, and the flat namespace cannot stand in:
    // the getter is the only thing that decodes, so falling through would publish the payload again.
    const object = bound(binding.boundAs);
    if (object) return object[binding.accessor];
  }
  return values[binding.property]?.value;
}

/** A resolved mapping for one read — what the device binds at runtime. */
export interface Binding {
  id: string;
  standard: boolean;
  writable: boolean;
  read?: (value: never) => unknown;
  write?: (value: never) => unknown;
  capability: string;
  property: string;
  /**
   * Where the value is READ: `dev[boundAs]()?.[accessor]`, the SDK's own typed getter.
   *
   * Both halves, because both are needed to reach it and neither is derivable from `property` —
   * `boundAs` is the capability object's fluent accessor (`camera`, `smart_light` → `smartLight`)
   * and `accessor` is the getter's name on it, which differs from the property name whenever a
   * member renames or borrows one.
   *
   * The getter is where a member's `decode` runs, and the flat property namespace it is read from
   * otherwise holds the value as STORED — for a decoding member those are different values. Absent
   * on a binding with no getter behind it (a write-only member), which falls back to the flat read.
   * See `readValue` in lib/device-base.ts.
   */
  boundAs?: string;
  accessor?: string;
  /**
   * A write on this capability runs an SDK METHOD rather than setting a property.
   *
   * Already narrowed to what this device installed, so a name it returns is one that can be called.
   * `undefined` back means the device cannot reach that value at all.
   */
  command?: (value: string, current: unknown) => string | undefined;
  /**
   * A write on this capability is a SETTER CALL rather than a property write.
   *
   * For a member the device never reports back: it has no entry in the flat property namespace, so
   * `setProperty` has no name to resolve, and the bound setter is the only way in.
   */
  setter?: { method: string; arg: string };
  /**
   * This capability was installed from its SETTER because the device offered no getter for it.
   *
   * A marker rather than an inference, because it is what tells `syncCapabilities` the binding is
   * PROVISIONAL: the capability id is already installed, so the id diff that normally triggers a
   * reconcile stays empty, and without this the binding would keep its setter-only shape for the life
   * of the device even after the read turned up. See {@link drivableWithoutRead}.
   */
  driveOnly?: true;
  /**
   * This capability is one part of a light's COLOUR (`light_hue` / `light_saturation`, and
   * `light_temperature` / `light_mode` where it has white channels), set together through the SDK's
   * `setColor` or `setColorRgbcw` verb rather than a property write. There is no colour read-back, so it
   * shows the last value set — see the colour listener in device-base and lib/color.ts.
   */
  color?: true;
  /**
   * The values this capability's SETTER accepts, when they are fewer than its read reports.
   *
   * A guard mode is the case: the SDK reads all nine modes the vendor's app names and writes only the
   * four whose frame is confirmed. {@link writable} therefore stays FALSE — the tile's picker lists
   * every value the capability can HOLD, so making it movable would offer five options that refuse —
   * and the write reaches the device through a Flow card whose own dropdown is this narrower set.
   *
   * Absent when the setter takes everything the read reports, which is the ordinary case: then
   * {@link writable} is true and the capability's own listener is the write path.
   */
  setValues?: readonly (string | number)[];
  /**
   * The stored value is an id into a runtime catalog, and the capability's option domain is that
   * catalog — fetched from eufy and installed per device with `setCapabilityOptions`.
   *
   * Carried by the device rather than applied as a `read` transform because the catalog fetch is
   * asynchronous, where a transform is a pure function of the value. See {@link LOOKUPS}.
   */
  lookup?: Lookup;
  /** The value is an instant in unix seconds, published through {@link localTime}. */
  timestamp?: true;
  /**
   * The SDK method that selects a {@link lookup} catalog entry, taking the catalog id as its only
   * argument — dispatched through `runRawArg`, not a property write.
   *
   * Present only where THIS device installed it, so a picker is offered exactly where the selection
   * can actually be made.
   */
  select?: string;
  /**
   * A SECOND capability this binding also drives, computed from the same value.
   *
   * `alarm_battery` from the battery level is the case: eufy reports a percentage but usually no
   * low-battery flag, so the app synthesises one at {@link LOW_BATTERY_PERCENT}. The derived capability
   * has no binding of its own — it is published from this one's value on every refresh, which is what
   * makes it self-clear when the battery is charged.
   */
  derive?: { id: string; from: (raw: unknown) => boolean };
}

/**
 * The level at or below which the derived {@link Binding.derive} low-battery alarm reads true.
 *
 * eufy reports a battery percentage for its battery devices but, for most, no discrete low-battery
 * flag — so `alarm_battery` is synthesised from the level. 20% matches the threshold the sibling
 * consumer on this SDK uses, and is the usual "replace/charge soon" line.
 */
export const LOW_BATTERY_PERCENT = 20;

/**
 * Properties that are real, readable and deliberately NOT put on a tile.
 *
 * Rule 3, after "map to a standard capability" and "generate one": some properties are settings, not
 * controls. A Homey tile is where a device is operated — the things someone reaches for while
 * standing in the room — and every raw number beside them costs attention that the ones that matter
 * needed. These are configured once in the eufy app, if ever, and then never touched again.
 *
 * They fail in two distinct ways, and both are worth naming because the fix differs:
 *
 *   - **A number with no meaning at the tile.** `workingMode`, `aiDetectType`, `recordDuration` and
 *     `recordInterval` render as sliders over a raw wire value — "AI Detect Type: 3" is not a
 *     control, it is a protocol field with a slider drawn on it. Giving them labelled pickers would
 *     take a verified enum domain per model, which the SDK does not have.
 *   - **A write-only setting that shows a value it cannot know.** `spotlightEnabled` and `colorTemp`
 *     are accepted by the device and never reported back, so the capability shows whatever this
 *     Homey last wrote — authoritative-looking and wrong the moment anyone touches the eufy app.
 *     `imageFlipped` is readable but is a mount-time setting; nobody flips their picture from a tile.
 *
 * Withheld from the TILE, not from the app: they stay in the SDK, and a Flow card can still expose
 * one where a caller asks for it. Removing an entry is how one comes back.
 */
export const WITHHELD: ReadonlySet<string> = new Set([
  'battery.workingMode',
  'battery.recordDuration',
  'battery.recordInterval',
  'motion.aiDetectType',
  'camera.imageFlipped',
  'light.spotlightEnabled',
  'light.colorTemp',
  // PTZ readouts on a camera that cannot pan or tilt. All three are `guessed` placeholders that the
  // SDK says no probed device reports — and `tiltAngle` claims param 1207, which the dictionary has
  // as `rotateImage` ("Image rotate 180°", write verified live) on ten-plus models, most of them not
  // PTZ at all. So on an ordinary camera that reports 1207 this was not clutter, it was an
  // image-rotate flag rendered as a tilt angle in degrees. Movement is command-driven anyway: there
  // is no "go to angle X" write for these to pair with.
  'ptz.panAngle',
  'ptz.tiltAngle',
  'ptz.rotationSpeed',
  // Withheld so the read alone never installs a `locked` nobody can operate: it is installed from the
  // lock/unlock verbs instead, and publishes this same read. See `capabilitiesFor`.
  'lock.locked',
  // The RTSP publish switch. It is not a setting on this app's cameras, it is the app's own
  // machinery: `lib/rtsp-video.ts` turns it on when somebody opens a tile and withdraws it a minute
  // after the last viewer leaves, because a publication left on encodes continuously — a flat cell on
  // a battery model, and a station's one serving slot held against every other camera. A button
  // beside that is two hands on the same switch: turning it ON publishes a camera nothing is
  // watching, which the idle sweeper then withdraws under the person who pressed it; turning it OFF
  // kills a stream the app believes it is serving.
  //
  // It could not show the truth either. The switch is announced when the station STARTS a stream and
  // nothing moves the reading after, so the capability sat lit long after the publication was
  // withdrawn — reported from the field as a button reading ON for a camera the eufy app itself
  // showed as off. The address the app publishes on is still visible, as the `rtspUrl` device
  // SETTING, which is what somebody pointing a NAS at this camera actually needs.
  'rtsp.rtspStream',
  // The device-reported RTSP URL — a read the SDK surfaces as `rtsp.rtspUrl` so a host can adopt the
  // live stream. It embeds the camera's current credentials, so rendering it as a tile sensor would put
  // a secret on screen and into Insights. The app reads it programmatically (lib/camera-device.ts) to
  // feed Homey's video handle; it must never become a visible capability. Withheld to keep it off both.
  'rtsp.rtspUrl',
  // Privacy mode is a write-only P2P burst the SDK exposes on EVERY camera-codec device — it declares
  // no param and reports nothing back, so there is no per-device evidence to gate it on and no way to
  // show it "only where supported". The sibling consumer on this same SDK (homebridge-eufy-security)
  // omits it for exactly this reason and exposes only the evidence-gated camera on/off (`onoff`), which
  // this app keeps. Withheld to match: no button and no Flow card, rather than a control that may do
  // nothing on cameras that do not support the burst.
  'camera.privacy',
  // The find-robot DP read back. A MOMENTARY trigger with no durable state — the SDK says a robot
  // that has never been asked to beep reports nothing, so the getter is usually not even installed —
  // and its write is the `locate()` method, not this name, so `setProperty` could never reach it. It
  // shipped as a "Turn Locating on or off" card beside "Find the robot", the card that really is this
  // wire, and every run of it failed. The method's card is the control; this is not a readout.
  'locate.locating',
  // The light's SELECTED gallery effect, beside `lightCloudEffectId`, the one actually RUNNING. Two
  // readouts of the same thing, both showing a bare catalog number, and the SDK is explicit that the
  // running one "is the read that answers 'is an effect playing'" — so that is the one kept, and it is
  // shown as the effect's NAME rather than its id (see LOOKUPS). The selection is what the "Play a
  // light effect" card sets; a second number saying what was last picked adds nothing to a tile.
  'smart_light.lightEffectId',
  // The robot's identity fields, decoded out of the `DeviceInfo` payload the dock capability owns.
  // A MAC address, an SSID, an IP and a hardware revision say what the unit IS; a capability is a
  // control or a reading someone acts on, and none of these is either — they never change while the
  // robot stays on the same network, and there is nothing to press when they do. The first three also
  // put the home's network identifiers on a shared dashboard and into Insights history.
  'vacuum_clean.macAddress',
  'vacuum_clean.wifiSsid',
  'vacuum_clean.wifiIp',
  'vacuum_clean.hardwareVersion',
  // The rest of a robot's readings beyond what someone checks on it. A RoboVac reports some sixty
  // properties, and every one became a tile row — most blank on any given model, and most never
  // looked at: the tile keeps status, battery, charging, error, clean mode, suction, mop level, the
  // dock, the five consumable counters, last and lifetime run totals, and the everyday settings
  // (child lock, do-not-disturb, pet mode, AI See, volume). Everything below is one of:
  //
  //   - map and firmware internals, voice-pack ids, schedule and scene counts — diagnostics with no
  //     meaning to act on from a tile;
  //   - the do-not-disturb window's live flag and times, and what started the current job — the
  //     do-not-disturb switch beside them is the reading kept;
  //   - consumables only some docks have (scraper, sensors, waste-water tank and filter, the robot's
  //     dirty-water basin and the station's filter tray), blank on every other robot, which is what
  //     makes two robots' tiles differ row for row;
  //   - per-run cleaning details and rarely used toggles, configured once in the eufy app.
  //
  // WiFi signal goes with them, on both clean lines (`wifiSignal` and the legacy line's `rssi`), for
  // the same reason as the identity fields above: it says nothing to act on.
  'vacuum_clean.voicePack',
  'vacuum_clean.defaultVoicePack',
  'vacuum_clean.voicePackState',
  'vacuum_clean.voicePackVersion',
  'vacuum_clean.scheduleCount',
  'vacuum_clean.activeScheduleCount',
  'vacuum_clean.sceneCount',
  'vacuum_clean.usableSceneCount',
  'vacuum_clean.hasValidMap',
  'vacuum_clean.mapLayers',
  'vacuum_clean.cleanStrategyVersion',
  'vacuum_clean.wifiSignal',
  'vacuum_clean.rssi',
  'vacuum_clean.triggerSource',
  'vacuum_clean.doNotDisturbActive',
  'vacuum_clean.doNotDisturbStart',
  'vacuum_clean.doNotDisturbEnd',
  'vacuum_clean.scraperHours',
  'vacuum_clean.sensorHours',
  'vacuum_clean.dirtyWaterTankHours',
  'vacuum_clean.dirtyWaterFilterHours',
  'vacuum_clean.robDirtyWaterBasinHours',
  'vacuum_clean.staFilterTrayHours',
  'vacuum_clean.carpetStrategy',
  'vacuum_clean.cleanExtent',
  'vacuum_clean.smartMode',
  'vacuum_clean.mopCornerClean',
  'vacuum_clean.cleanTimes',
  'vacuum_clean.resumeClean',
  'vacuum_clean.cruiseContinue',
  'vacuum_clean.multiMap',
  'vacuum_clean.waterLevelSwitch',
  'vacuum_clean.suggestRestricted',
  'vacuum_clean.deepMopCorner',
  'vacuum_clean.dustFullRemindMinutes',
  'vacuum_clean.poopAvoidance',
  'vacuum_clean.livePhoto',
  'vacuum_clean.smartFollow',
  'vacuum_dock.dockFirmwareVersion',
  // The Smart Sock's raw codes and unscaled readings. The SDK publishes no meaning for them, so each
  // would be a bare number on the tile.
  'smart_sock.sleepState',
  'smart_sock.sleepDurationRaw',
  'smart_sock.movementCode',
  'smart_sock.movementValue',
  'smart_sock.wearCode',
  'smart_sock.wearValue',
  'smart_sock.wearThreshold',
  'smart_sock.chargeCode',
]);

/** Whether this property is withheld from the tile. See {@link WITHHELD}. */
export function isWithheld(capability: string, property: string): boolean {
  return WITHHELD.has(`${capability}.${property}`);
}

/**
 * Toggle-settings kept OFF the tile, but kept on the device.
 *
 * A fourth rule, between "generate a control" and "withhold entirely". A writable boolean renders as
 * a tile button (see {@link shapeOf}), and the device offers many that are settings rather than the
 * controls someone reaches for standing in the room: recording toggles, detection sub-switches, the
 * doorbell chime and WDR options, the locate beep. An entry sensor's own buzzer tone and volume are the
 * same kind of setting in a picker and a slider rather than a button, and are kept off the same way. A wall of them reads as a control panel of
 * switches configured once in the eufy app and never touched from Homey.
 *
 * So they are hidden from the TILE — the generator renders them `uiComponent: null` — but the
 * capability stays on the device, setable and readable, which is what keeps them controllable from
 * FLOW. Four on-device controls earn a button and are deliberately NOT here (status LED, the
 * floodlight, vacuum BoostIQ and vacuum power); every other custom toggle is either here or, where
 * it cannot be gated at all, {@link WITHHELD} — see `camera.privacy` and `rtsp.rtspStream`.
 *
 * The difference from {@link WITHHELD}: a withheld property leaves the device entirely (no control,
 * no Flow card); a tile-hidden one keeps its capability and its Flow cards, and only loses the button.
 */
export const TILE_HIDDEN: ReadonlySet<string> = new Set([
  'audio.audioRecording',
  'audio.speaker',
  'battery.recordAutoStop',
  'camera.antiTheftDetection',
  'contact.alarmSoundType',
  'contact.alarmVolume',
  'doorbell.mechanicalChimeSwitch',
  'doorbell.wdrSwitch',
  'motion.humanOnlyAtNight',
  'motion.loiteringDetection',
  'motion.motionDetection',
  'motion.testMode',
]);

/** Whether this property is kept off the tile but on the device. See {@link TILE_HIDDEN}. */
export function isTileHidden(capability: string, property: string): boolean {
  return TILE_HIDDEN.has(`${capability}.${property}`);
}

/** The tiles whose devices can be a camera, and so can carry the camera-only settings below. */
const CAMERA_TILES: readonly Tile[] = ['camera', 'doorbell'];

/**
 * Properties whose meaning is confined to some tiles, though the capability they live on is not.
 *
 * A third axis beside {@link WITHHELD} (never offered) and {@link TILE_HIDDEN} (offered, no button):
 * the property is a real control on ONE kind of device and nonsense on another, and the SDK groups it
 * with the capability that carries its wire rather than with the product it belongs to.
 *
 * `battery` is the whole of it today. It owns the universal power reads — level, charging,
 * temperature, health — which every battery device has, and it also owns a camera's recording and
 * solar settings, because those ride the same battery params. `TILE_CAPABILITIES` gives a robot
 * vacuum `battery` for its charge level, and with it came "Turn Record Auto Stop on or off" — a
 * camera's stop-recording-when-motion-ends switch — as a Flow card on a robot.
 *
 * Over-inclusion is safe for a TRIGGER (a card that never fires) and not for a CONTROL: a card that
 * commands hardware has to mean something on the device it is offered for. Keyed
 * `<capability>.<property>` → the tiles that may offer it.
 */
export const TILE_SCOPED: Readonly<Record<string, readonly Tile[]>> = {
  // Customize-Recording settings: how long a clip runs, how soon the next may start, and whether it
  // stops when motion ends. Their siblings `recordDuration`/`recordInterval` are WITHHELD outright.
  'battery.recordAutoStop': CAMERA_TILES,
  // The solar accessory: which supply the unit is on, how much light the panel is getting, and
  // whether it charged in the last day. eufy sells the panel for its cameras.
  'battery.powerSource': CAMERA_TILES,
  'battery.solarIntensity': CAMERA_TILES,
  'battery.solarConnected24h': CAMERA_TILES,
  // Camera power accounting — the vendor's own name for both says which device they describe.
  'battery.batteryPowerStats': CAMERA_TILES,
  'battery.cameraInfo': CAMERA_TILES,
  // Playing one needs the live stream, which a video lock's tile does not carry.
  'doorbell.playQuickResponse': CAMERA_TILES,
  // A standalone siren can be stopped but not sounded, and the other two are a HomeBase's own settings.
  'siren.trigger': [...CAMERA_TILES, 'station'],
  'siren.alarmVolume': ['station'],
  'siren.hubAlarmTone': [...CAMERA_TILES, 'station'],
};

/**
 * Whether a tile may offer this property. See {@link TILE_SCOPED}.
 *
 * `undefined` for the tile — a caller with no tile in hand, such as a spec — answers `true`: the
 * scoping is about which tile presents a control, and there is nothing to decide without one.
 */
export function isOfferedOnTile(tile: Tile | undefined, capability: string, property: string): boolean {
  const tiles = TILE_SCOPED[`${capability}.${property}`];
  return !tiles || tile === undefined || tiles.includes(tile);
}

/** How a property with no standard equivalent is rendered as a custom capability. */
export interface Shape {
  type: 'boolean' | 'number' | 'string' | 'enum';
  uiComponent: 'button' | 'sensor' | 'picker' | 'slider' | null;
  insights: boolean;
}

/** Custom capability ids are prefixed so they can never collide with a Homey system capability. */
export const CUSTOM_PREFIX = 'eufy_';

/**
 * Homey's `vacuumcleaner_state` → the SDK verb that brings it about.
 *
 * This is what makes the tile's own picker and Homey's built-in *Start cleaning* / *Return to dock* /
 * *Stop* Flow cards work: those cards set the capability, and the capability's write lands here.
 *
 * Three of the five values map, and the two that do not are refused rather than approximated:
 *
 * - `cleaning` — `resumeCleaning` when the robot is PAUSED, otherwise `startCleaning`. The SDK is
 *   explicit that starting is a fresh run, so picking "cleaning" on a paused robot would silently
 *   throw away where it had got to. Falls back to starting where resume is not installed.
 * - `stopped` — `pauseCleaning`, the safer reading of "stop": the job stays resumable. eufy's true stop
 *   verb, `stopCleaning`, ends the job and has a Flow card of its own.
 * - `docked` and `charging` — `returnToDock`. Two values, one verb, because driving home IS how the
 *   robot charges; there is no separate "go and charge" command to give it.
 * - `spot_cleaning` — refused. eufy has no confirmed spot-clean verb, and the nearest thing
 *   (`startCleaning`) would send the robot over the whole floor instead of the one spot asked for.
 */
export const VACUUM_STATE_COMMANDS: CommandEntry = {
  methods: ['startCleaning', 'resumeCleaning', 'pauseCleaning', 'returnToDock'],
  pick: (value, current) => {
    switch (value) {
      case 'cleaning':
        return current === 'paused' ? ['resumeCleaning', 'startCleaning'] : ['startCleaning'];
      case 'stopped':
        return ['pauseCleaning'];
      case 'docked':
      case 'charging':
        return ['returnToDock'];
      default:
        return [];
    }
  },
};

/**
 * Rule 1 — the standard-capability table.
 *
 * `read` converts an SDK value to Homey's representation; `write` converts back. A pair is only
 * declared where the two representations genuinely differ, so most entries are a bare id.
 */
export const STANDARD: Readonly<Record<string, StandardEntry>> = {
  // --- power -------------------------------------------------------------
  'battery.battery': { id: 'measure_battery' },
  'lock.battery': { id: 'measure_battery' },
  'vacuum_clean.battery': { id: 'measure_battery' },
  'mower.battery': { id: 'measure_battery' },
  // A Smart Display's charge is param 8001 in its OWN id space, not the security line's 1101, so the
  // SDK reports it on `display` rather than on `battery` — see the display line's namespace split. From
  // Homey's side that distinction does not exist: a charge is a charge, and it belongs in the standard
  // capability that draws the battery indicator and keeps Insights history.
  //
  // It is also the WHOLE of what a display offers. The SDK names three more of its params — its model
  // code, its retail name and something version-shaped — and deliberately gives none of them a typed
  // getter: the first two restate what `info` already answers, and the third is a `guessed` id, which
  // must not reach a surface where nobody can see the label. So nothing here maps them.
  'display.battery': { id: 'measure_battery' },
  'smart_sock.battery': { id: 'measure_battery' },
  'battery.batteryLow': { id: 'alarm_battery' },
  'keypad.batteryLow': { id: 'alarm_battery' },
  'battery.charging': {
    id: 'battery_charging_state',
    read: (v) => (v ? 'charging' : 'discharging'),
  },
  'keypad.charging': {
    id: 'battery_charging_state',
    read: (v) => (v ? 'charging' : 'discharging'),
  },
  'battery.batteryTemperature': { id: 'measure_temperature' },

  // --- signal ------------------------------------------------------------
  'link.rssi': { id: 'measure_signal_strength' },
  'smart_sock.rssi': { id: 'measure_signal_strength' },
  'vacuum_clean.rssi': { id: 'measure_signal_strength' },
  'camera.wifiRssi': { id: 'measure_signal_strength' },

  // --- detection ---------------------------------------------------------
  // `person_detection` contributes no state property: the device announces a person as a push event,
  // and the events own `alarm_motion` and `eufy_detect_person` — see lib/detection.ts.
  'contact.contact': { id: 'alarm_contact' },
  'contact.tampered': { id: 'alarm_tamper' },
  'leak.leakDetected': { id: 'alarm_water' },
  'smoke.smokeDetected': { id: 'alarm_smoke' },
  'siren.siren': { id: 'alarm_generic' },

  // --- actuation ---------------------------------------------------------
  //
  // `onoff` means THE DEVICE is on, so only the property that answers that may claim it. A camera's
  // `enabled` and a bulb's `lightPower` do; a camera's floodlight and a robot's power switch do not,
  // and both used to:
  //
  //   - A Floodlight Cam has BOTH `camera.enabled` and `light.light` (the `light` capability is
  //     detected off genuine spotlight params — 1400/1401/1403/6080/6082 — and floodlight model
  //     names). Two properties, one `onoff`, resolved first-wins by whichever `describe().details`
  //     happened to list first: the user got a switch that turned off either the camera or the
  //     spotlight, with no way to tell which. `light.brightness` went with it, because Homey renders
  //     `dim` as the brightness of the thing `onoff` switches — pairing the camera's power with the
  //     spotlight's level would be a second, quieter version of the same lie.
  //   - A robot's `power` is its power switch, and the SDK is explicit that it is NOT a way to start
  //     a job. Beside `vacuumcleaner_state`, which IS, an `onoff` reads as start/stop and would be
  //     pressed as one.
  //
  // Both are still offered, as generated capabilities of their own, where a name says what they do.
  //
  // `lock.locked` is here ONLY so the generator does not emit a custom `eufy_lock_locked` for it. It is
  // WITHHELD, and the real `locked` capability is installed from the lock/unlock verbs — see
  // `capabilitiesFor`.
  'lock.locked': { id: 'locked', writable: true },
  'camera.enabled': { id: 'onoff', writable: true },
  'smart_light.lightPower': { id: 'onoff', writable: true },

  // Homey `dim` is 0..1; the eufy brightness property is a percentage. Only the bulb's, though — see
  // the note above for why a camera's spotlight brightness is not the brightness of its `onoff`.
  'smart_light.lightBrightness': {
    id: 'dim',
    writable: true,
    read: (v) => clamp01(v / 100),
    write: (v) => Math.round(clamp01(v) * 100),
  },

  // Homey `volume_set` is 0..1; the eufy speaker volume is a percentage.
  'audio.speakerVolume': {
    id: 'volume_set',
    writable: true,
    read: (v) => clamp01(v / 100),
    write: (v) => Math.round(clamp01(v) * 100),
  },
  // The SDK property is "is the microphone ON"; Homey's is "is it MUTED".
  'audio.microphone': { id: 'volume_mute', writable: true, read: (v) => !v, write: (v) => !v },

  // --- guard mode --------------------------------------------------------
  // DELIBERATELY ABSENT. `homealarm_state` has three states and a station has nine modes, so mapping it
  // meant two controls for one thing: Homey's three-state picker beside the generated nine-mode one, and
  // a SET card for each. That was the right trade only while eufy's other six modes could not be
  // written — the standard capability was then the one control that worked. All nine are settable now,
  // so the mapping's own justification is gone and the generated picker is the whole surface. See the
  // `arming.mode` entry in DRIVEN_WITHOUT_READ for how it reaches a station that has not reported yet.

  // --- vacuum ------------------------------------------------------------
  // `returning` and `error` have no Homey equivalent and are deliberately left unmapped rather than
  // flattened; `alsoCustom` keeps the precise activity visible beside this.
  //
  // Writable through COMMANDS rather than a property write — the SDK reports the activity read-only,
  // because a robot's state is something it tells you, not something you store on it.
  'vacuum_clean.activity': {
    id: 'vacuumcleaner_state',
    alsoCustom: true,
    read: (v) => VACUUM_ACTIVITY_TO_HOMEY[String(v)],
    command: VACUUM_STATE_COMMANDS,
  },
  'vacuum_clean.waterTank': { id: 'alarm_tank_empty', read: (v) => !v },
  'vacuum_clean.mopPad': { id: 'alarm_cleaning_pad_missing', read: (v) => !v },
};

/**
 * The SDK's vacuum activity → Homey's `vacuumcleaner_state`.
 *
 * The SDK reports `idle | error | docked | cleaning | returning | paused | unknown`; Homey offers
 * `cleaning | spot_cleaning | docked | charging | stopped`. Four map cleanly. `returning` does not —
 * a robot driving home is neither cleaning nor docked, and calling it either would fire the wrong
 * Flow — so it is left unmapped, as are `error` and `unknown`, which are not run states at all.
 *
 * `charging` is unreachable by design: the SDK folds the charging status into `docked`, so claiming
 * it would be inventing a distinction the device did not report.
 */
const VACUUM_ACTIVITY_TO_HOMEY: Readonly<Record<string, string | undefined>> = {
  cleaning: 'cleaning',
  docked: 'docked',
  idle: 'stopped',
  paused: 'stopped',
};
function clamp01(n: unknown): number {
  return Math.min(1, Math.max(0, Number(n)));
}

/**
 * Rule 2 — how a property with no standard equivalent is rendered.
 *
 * Mirrors the rule `ha-eufy-sdk-bridge` documents for Home Assistant entities (writable bool →
 * switch, enum → select, number → number, else sensor), so the two hosts present the same device the
 * same way. A divergence between them should be a deliberate note, not an accident.
 *
 */
export function shapeOf(read: Pick<Read, 'type' | 'writable' | 'labels' | 'kind'>): Shape | null {
  const { type, writable } = read;
  // A writable boolean renders as a BUTTON, not a toggle. Both hold state — `volume_mute` is a
  // getable, setable boolean button in Homey's own capability set — but a wall of toggles reads as a
  // control panel, while buttons read as the settings-like switches these actually are.
  if (type === 'bool') return { type: 'boolean', uiComponent: writable ? 'button' : 'sensor', insights: true };
  // A picker the user cannot move is a control that does nothing; a read-only enum is a readout.
  // LABELS decide this, not the stored type. Half the SDK's named domains are stored as a number and
  // typed `number` — a siren's volume is 1/2/3 for Low/Mid/High, a robot's suction 0..5 for
  // Quiet..MaxPro — and rendering those as sliders put a raw wire integer on the tile with no hint
  // that 4 means BoostIQ. `labels` is the SDK's own `enumValues` for the read (its `values` alone is
  // not enough: a decoded domain like the vacuum's activity states names its members and has nothing
  // to translate them to). Both generators read it from the same place, so the capability file and
  // the runtime binding cannot disagree about which shape a property has.
  //
  // This is also what `ha-eufy-sdk-bridge` already did — "a fixed set of choices is a select when
  // writable, a labelled sensor otherwise, regardless of the wire type" — so the two hosts now agree
  // again on the same devices rather than one of them showing the number behind the name.
  if (type === 'enum' || Object.keys(read.labels ?? {}).length) {
    return { type: 'enum', uiComponent: writable ? 'picker' : 'sensor', insights: false };
  }
  // An instant is stored as unix seconds, which nobody can read off a tile: it is shown as a local time.
  if (read.kind === 'timestamp') return { type: 'string', uiComponent: 'sensor', insights: false };
  if (type === 'number' || NUMERIC_KINDS.has(read.kind ?? '')) {
    return { type: 'number', uiComponent: writable ? 'slider' : 'sensor', insights: true };
  }
  if (type === 'string') return { type: 'string', uiComponent: 'sensor', insights: false };
  return null; // unrenderable — omitted, with a log line at the call site
}

/** What {@link capabilitiesFor} needs of a device to pick a {@link DEVICE_DOMAINS} read's variant. */
export interface DeviceDomains {
  /** The bound-capability field naming what the unit accepts — `suction().supportedLevels`. */
  supported(capability: string, field: string): unknown;
  /** The capability ids the device already carries. */
  installed: readonly string[];
}

/**
 * The SDK value kinds whose value is a number, whatever type stores it. `enum` is not here: a named
 * domain is a picker.
 */
export const NUMERIC_KINDS: ReadonlySet<string> = new Set([
  'percent',
  'celsius',
  'dbm',
  'seconds',
  'hours',
  'megabytes',
  'degrees',
  'scalar',
]);

/**
 * Properties the tile shows in another unit than the SDK's: `per` is how many SDK units make one of `unit`,
 * and `min`, `max` and `step` are in `unit`.
 *
 * The products' settings bundles send a snooze of 0, 900, 1800, 3600, 7200, 21600 or 43200 seconds, all
 * multiples of the step. The value's Flow cards stay in the SDK's unit, because saved Flows hold it.
 */
export const TILE_UNITS: Readonly<
  Record<string, { unit: string; per: number; min: number; max: number; step: number }>
> = {
  'motion.snoozeTime': { unit: 'min', per: 60, min: 0, max: 720, step: 15 },
};

/** The generated capability id for a property with no standard equivalent. */
export function customIdFor(capability: string, property: string): string {
  return `${CUSTOM_PREFIX}${capability}_${property}`.toLowerCase().replace(/[^a-z0-9_]/g, '_');
}

/**
 * Resolve one `ReadDescriptor` to the Homey capability that should carry it.
 *
 * @param capability the SDK capability id (`battery`, `camera`, …)
 * @param read a `ReadDescriptor` from `describe().details[].reads[]`
 * @param installed the callable actions on the same capability ({@link callableActions}), which is
 *   what decides whether a COMMAND capability is writable on this device. Omitted means none, so a
 *   caller that does not pass them gets the read-only surface rather than a control that cannot act.
 * @param declared every action the capability installed regardless of arity
 *   ({@link declaredActions}), which is what decides whether a runtime-catalog SELECTOR is reachable —
 *   it takes the catalog id, so it is not nullary and `installed` deliberately excludes it. Defaults
 *   to `installed`, which is the conservative answer for a caller that has only the nullary set.
 */
export function resolveRead(
  capability: string,
  read: Read,
  installed: ReadonlySet<string> = new Set(),
  declared: ReadonlySet<string> = installed,
): Omit<Binding, 'capability' | 'property'> | null {
  const key = `${capability}.${read.property}`;
  if (WITHHELD.has(key)) return null;
  const std = STANDARD[key];
  if (std) {
    const command = std.command && commandFor(std.command, installed);
    return {
      id: std.id,
      standard: true,
      // The SDK's `writable` is authoritative about the DEVICE: it is read off the bound object, so it
      // already means "a caller can write this on this unit". What it does not say is whether the write
      // is reachable by NAME — see {@link hasWriteRoute}. A command capability is different again: its
      // value is not a property the device stores at all, so what makes it writable is having a verb to
      // call, not a settable read.
      writable: command ? true : Boolean(std.writable && read.writable && hasWriteRoute(read.property)),
      read: std.read,
      write: std.write,
      command,
    };
  }
  const shape = shapeOf(read);
  if (!shape) return null;
  const lookup = LOOKUPS[key];
  if (lookup) {
    // Writable like a COMMAND capability is writable: the app accepts the write and the WRITE reports
    // what this device cannot do, rather than the capability going silently read-only. `select` is
    // present only where the device installed the verb, and its absence is what the write refuses on —
    // the same shape as a command whose resolver reaches no verb for the value asked for.
    const select = declared.has(lookup.select) ? lookup.select : undefined;
    return {
      id: customIdFor(capability, read.property),
      standard: false,
      writable: true,
      lookup: lookup.catalog,
      ...(select ? { select } : {}),
    };
  }
  const per = TILE_UNITS[key]?.per;
  if (per) {
    return {
      id: customIdFor(capability, read.property),
      standard: false,
      writable: read.writable && hasWriteRoute(read.property),
      read: (v) => (Number.isFinite(Number(v)) ? Number(v) / per : undefined),
      write: (v) => Math.round(Number(v) * per),
    };
  }
  return {
    id: customIdFor(capability, read.property),
    standard: false,
    writable: read.writable && hasWriteRoute(read.property),
    ...(read.kind === 'timestamp' ? { timestamp: true as const } : coercionFor(shape, read)),
  };
}

/** Unix seconds as a date and time in the Homey's language and time zone; `undefined` for no usable instant. */
export function localTime(seconds: unknown, language: string, timeZone: string): string | undefined {
  const date = new Date(Number(seconds) * 1000);
  if (!(date.getTime() > 0)) return undefined;
  return date.toLocaleString(language, { dateStyle: 'medium', timeStyle: 'short', timeZone });
}

/**
 * Reads whose stored value is an ID INTO A RUNTIME CATALOG, rendered as a PICKER over that catalog.
 *
 * A light's running effect is `10451`, and the gallery that says `10451` is "Presidents Day" is
 * fetched per account at runtime — so there is no domain to declare in the manifest and no
 * `enumValues` to render one from. A number capability showed the bare id, which is neither a readout
 * a person can use nor a control they can move.
 *
 * So these bind as an ENUM capability whose option domain is installed per device at runtime, from
 * the same cached catalog the effect Flow card's autocomplete is drawn from — see
 * `app.lightEffectDomain` and `syncCatalogOptions` in lib/device-base.ts. Homey's manifest still needs
 * a non-empty domain for the capability to render at all, so the definition ships {@link CATALOG_SEED}
 * and the device widens it; `values` is a documented enum capability option and per-device capability
 * options are what `setCapabilityOptions` sets.
 *
 * The picker both SHOWS the running effect by name and selects a new one, which is why it replaced the
 * text readout that used to sit here: the write is `select`, dispatched through `runRawArg`, and a
 * device that did not install that verb keeps the same control read-only rather than losing it.
 */
export const LOOKUPS: Readonly<Record<string, CatalogRead>> = {
  'smart_light.lightCloudEffectId': { catalog: 'lightEffect', select: 'setEffect' },
};

/** The catalog a {@link LOOKUPS} read draws its option domain from. */
export type Lookup = 'lightEffect';

/** One {@link LOOKUPS} entry: which catalog names the value, and the verb that selects an entry. */
export interface CatalogRead {
  catalog: Lookup;
  /** The SDK method that selects an entry, taking the catalog id as its only argument. */
  select: string;
}

/**
 * Reads whose WRITABLE domain is narrower on a given unit than the scale the capability names.
 *
 * A robot's suction is the case. `SuctionLevel` is a fixed value→label scale shared by every RoboVac —
 * `2` means Turbo whichever robot reports it. WHICH levels a robot can be SET to is a per-SKU fact: the
 * SDK reads the model's own `get_product_data_point` range for the data point and publishes it on the
 * bound capability, and an X10 Omni's range is the four levels its own app offers, not the six the
 * scale names.
 *
 * So the set, condition and trigger cards take an autocomplete rather than a dropdown: a dropdown's
 * options are baked into the manifest and are the same for every device in the tile, while an
 * autocomplete is filled per device, at the moment the Flow is being built — the only place Homey lets
 * a card's options depend on which device the card is pointed at. A robot whose catalog does not name
 * a range offers the whole scale, exactly as the dropdown did.
 *
 * Keyed `<capability>.<property>`, and the value is the field on the BOUND capability that names the
 * accepted values — read live, because it is per unit and the manifest cannot carry it.
 *
 * The tile's picker is narrowed too, by giving the device a different CAPABILITY rather than different
 * options: see {@link domainVariantId}.
 */
export const DEVICE_DOMAINS: Readonly<Record<string, string>> = {
  'suction.suction': 'supportedLevels',
};

/** The bound field naming what THIS device accepts for a read, where one exists. See {@link DEVICE_DOMAINS}. */
export function deviceDomainFor(capability: string, property: string): string | undefined {
  return DEVICE_DOMAINS[`${capability}.${property}`];
}

/**
 * The capability id a {@link DEVICE_DOMAINS} read is installed under, for the options this unit offers.
 *
 * A picker's options are the `values` of its capability DEFINITION. Narrowing them per device with
 * `setCapabilityOptions({ values })` was tried and the tile went on listing all six suction levels on a
 * robot whose own menu has four — the Flow card beside it, filled from the same `supportedLevels`,
 * offered the right four. So the narrowing is done the way Homey does render: the generator writes one
 * definition per prefix of the domain ({@link domainVariants}), and a robot installs the one naming
 * what it offers — `eufy_suction_suction_0_1_2_3` for an X10 Omni's Quiet..Max.
 *
 * The whole domain answers the base id, which is the definition every robot carried before this and
 * the one a robot whose catalog names the full scale keeps.
 *
 * The picker is then what the robot can be SET to, and a level it reports outside that set is one
 * Homey rejects: `publish` logs it once and the tile keeps the last level. No robot has been seen to
 * do so — BoostIQ-on-carpet is the separate `boostIq` toggle in the SDK — and that log line is the
 * evidence to look for if one does.
 *
 * A device that names NO set has no opinion, and keeps whichever of these it already carries: the
 * catalog behind the set is fetched, and a start where the fetch failed must not swap a correctly
 * narrowed picker back to six levels until the next one succeeds. A device carrying none gets the base.
 */
export function domainVariantId(
  baseId: string,
  domain: readonly string[],
  supported: unknown,
  installed: readonly string[] = [],
): string {
  const ids = acceptedIds(supported);
  if (!ids) return installed.find((id) => variantBaseOf(id) === baseId) ?? baseId;
  const top = domain.reduce((last, id, i) => (ids.has(id) ? i : last), -1);
  return top >= 0 && top < domain.length - 1 ? variantIdFor(baseId, domain.slice(0, top + 1)) : baseId;
}

/** The id of the definition whose picker offers exactly `ids` — see {@link domainVariantId}. */
export function variantIdFor(baseId: string, ids: readonly string[]): string {
  return `${baseId}_${ids.join('_')}`.toLowerCase().replace(/[^a-z0-9_]/g, '_');
}

/**
 * Every narrowed option set a definition is generated for: each PREFIX of the domain — Quiet..Standard,
 * Quiet..Turbo, and so on — five for suction's six levels.
 *
 * Prefixes because the scale is ordered by power and the ranges eufy's catalogs carry start at Quiet:
 * the SDK's T2351 fixture is `[0, 1, 2, 3]`, and `eufy-clean` (behind the `com.eufylife.home` app)
 * drives every DP-158 robot with exactly Quiet, Standard, Turbo, Max, collapsing an X10's
 * `MAX_PLUS` onto Max. {@link domainVariantId} is still total over any set: a catalog naming a gap
 * gets the shortest prefix that covers it, so every level it offers is on the picker, and a level in
 * the gap is refused by the write like any other level the robot does not offer.
 */
export function domainVariants(domain: readonly string[]): string[][] {
  return domain.slice(1).map((_, i) => domain.slice(0, i + 1));
}

/**
 * The base id a capability stands in for, when it is a {@link DEVICE_DOMAINS} or {@link PRODUCT_OPTIONS}
 * read — the base itself or one of its narrowed variants — and `undefined` for every other id.
 *
 * The Flow cards are generated once per tile from the SDK's tables, so they carry the BASE id; a robot
 * carries a variant. This is how a card finds the capability its device actually has.
 */
export function variantBaseOf(id: string): string | undefined {
  for (const key of [...Object.keys(DEVICE_DOMAINS), ...PRODUCT_DOMAINS.keys()]) {
    const [capability, property] = key.split('.') as [string, string];
    const base = customIdFor(capability, property);
    if (id === base || id.startsWith(`${base}_`)) return base;
  }
  return undefined;
}

/**
 * The installed ids a pass has replaced with another variant of the same base, to take off the device.
 *
 * The one exception to a reconcile that only adds, and a narrow one: a robot that came up on the base
 * before its catalog arrived would otherwise end with two suction pickers once its variant was added.
 * Only an id whose base the pass installed a DIFFERENT variant for is named — one the pass did not
 * mention at all is "not described yet", exactly as for every other capability.
 */
export function supersededVariants(installed: readonly string[], wanted: readonly string[]): string[] {
  const chosen = new Map<string, string>();
  for (const id of wanted) {
    const base = variantBaseOf(id);
    if (base) chosen.set(base, id);
  }
  return installed.filter((id) => {
    const base = variantBaseOf(id);
    return base !== undefined && chosen.has(base) && chosen.get(base) !== id;
  });
}

/**
 * The installed ids of {@link WITHHELD} properties, and the generated ids of properties a
 * {@link STANDARD} capability now carries, to take off the device.
 *
 * The second exception to a reconcile that only adds, and as narrow as the first: a property this app
 * withholds is never offered again, so its row on a device paired before it was withheld is not "not
 * described yet" — it is a row nothing will ever fill or remove. An id the pass still wants is never
 * named, so a definition that something else installs on purpose survives. The definitions themselves
 * stay in the manifest (see `RETIRED` in `tools/gen-capabilities.ts`), which is what lets Homey accept
 * the `removeCapability`.
 */
export function withheldInstalled(installed: readonly string[], wanted: readonly string[]): string[] {
  const keep = new Set(wanted);
  const withheld = new Set(
    [...WITHHELD, ...Object.keys(STANDARD).filter((key) => !STANDARD[key]!.alsoCustom)].map((key) => {
      const dot = key.indexOf('.');
      return customIdFor(key.slice(0, dot), key.slice(dot + 1));
    }),
  );
  return installed.filter((id) => withheld.has(id) && !keep.has(id));
}

/**
 * The installed capabilities this HOST cannot serve, to take off the device.
 *
 * The third exception to a reconcile that only adds. {@link SNAPSHOT_CAPABILITY} is installed from
 * device evidence, but a host that cannot decode a still (Homey Cloud spawns no `ffmpeg`) is never
 * offered it — so a button installed before that gate, or carried over from another host, is one
 * nothing on this host will ever serve. Named only when it is installed and the host refuses it.
 */
export function hostRefusedInstalled(installed: readonly string[], decodesStills: boolean): string[] {
  return !decodesStills && installed.includes(SNAPSHOT_CAPABILITY) ? [SNAPSHOT_CAPABILITY] : [];
}

/**
 * The installed guard-mode picker on a unit that does not offer one, to take off the device.
 *
 * The fourth exception to a reconcile that only adds. {@link offersGuardMode} is a TOPOLOGY fact, not
 * evidence still arriving, so a picker installed before it was asked — on a HomeBase with nothing
 * attached, or on a camera its HomeBase arms — is one nothing will ever make meaningful. Named only
 * when the answer is `false`; an unknown answer takes nothing off.
 */
export function guardModeRefusedInstalled(installed: readonly string[], guardMode: boolean | undefined): string[] {
  if (guardMode !== false) return [];
  const base = customIdFor(GUARD_MODE_SOURCE, 'armingMode');
  return installed.filter((id) => id === base || id.startsWith(`${base}_`));
}

/**
 * Whether the SDK's own detection hands this capability to a record that reports every param the
 * module reads or detects on, for the given model.
 */
function detectsWithEveryParam(capability: Capability, model: string | undefined, codec: DeviceManifest['codec']): boolean {
  const detection = (CAPABILITY_MODULES as Readonly<Record<string, { detection?: { evidenceParams?: readonly number[] } }>>)[capability]?.detection;
  const ids = new Set([...claimedParams([capability]), ...(detection?.evidenceParams ?? [])]);
  const params = Object.fromEntries([...ids].map((id) => [id, '0']));
  return detectCapabilities({ model, params }, codec).includes(capability);
}

/**
 * The SDK capabilities its detection refuses for this unit's MODEL: ones that every param they read
 * would give a record with no model, but not a record with this one.
 *
 * Absent from `capabilities` alone says nothing — the set widens as evidence arrives. A refusal tied
 * to the model is final instead: no later report changes the model, and the SDK withholds the
 * capability whatever params the unit reports. A capability detected by device type, name or the
 * product's thing description, which this record does not carry, fails both sides of the comparison
 * and is never named: the SDK decides a spotlight from the description, so a T8416's spotlight
 * params refuse nothing here, and its stale rows go with the run-wide removal instead.
 */
export function modelRefusedCapabilities(manifest: Pick<DeviceManifest, 'model' | 'codec' | 'capabilities'>): Capability[] {
  if (!manifest.model) return [];
  const has = new Set(manifest.capabilities);
  return (Object.keys(CAPABILITY_MODULES) as Capability[]).filter(
    (c) => !has.has(c) && detectsWithEveryParam(c, undefined, manifest.codec) && !detectsWithEveryParam(c, manifest.model, manifest.codec),
  );
}

/**
 * The installed rows of a capability the SDK refuses for this unit's model, to take off the device.
 *
 * The sixth exception to a reconcile that only adds — see {@link modelRefusedCapabilities} for why a
 * refusal tied to the model is final where an absence is not. A unit paired before the SDK refused
 * the capability keeps its rows otherwise, with nothing behind them, and every press answers that the
 * device carries no such write. Only the custom rows of the capability's members and properties are
 * named, and their picker variants; the definitions stay in the manifest, which is what lets Homey accept the removal.
 */
export function modelRefusedInstalled(
  installed: readonly string[],
  manifest: Pick<DeviceManifest, 'model' | 'codec' | 'capabilities'>,
): string[] {
  const bases = modelRefusedCapabilities(manifest).flatMap((c) => {
    const module = (CAPABILITY_MODULES as Readonly<Record<string, { members?: Record<string, unknown>; properties?: readonly { name: string }[] }>>)[c];
    const names = new Set([...Object.keys(module?.members ?? {}), ...(module?.properties ?? []).map((p) => p.name)]);
    return [...names].map((name) => customIdFor(c, name));
  });
  return installed.filter((id) => bases.some((base) => id === base || id.startsWith(`${base}_`)));
}

/** {@link CATALOG_GATED}'s products, by property key. */
const GATED_PRODUCTS: ReadonlyMap<string, ReadonlySet<string>> = new Map(
  Object.entries(CATALOG_GATED.members).map(([key, products]) => [key, new Set(products)]),
);
const CATALOGUED: ReadonlySet<string> = new Set(CATALOG_GATED.products);

/**
 * The installed rows of a property this unit's product can never have, to take off the device at once.
 *
 * A settings-bundle property exists only where the product's description lists its identifiers, and the
 * catalog holds every product's description: a product the catalog describes without them is refused the
 * property whatever the unit reports, so its rows need not wait out {@link UNSEEN_AFTER_MS}. Only the custom
 * rows of such a property and their picker variants are named, only for a product the catalog has, and
 * never one in `wanted`, what the SDK offers this pass, which wins over the catalog.
 */
export function catalogRefusedInstalled(
  installed: readonly string[],
  wanted: readonly string[],
  model: string | undefined,
): string[] {
  if (!model || !CATALOGUED.has(model)) return [];
  const bases = [...GATED_PRODUCTS]
    .filter(([, products]) => !products.has(model))
    .map(([key]) => {
      const [capability, property] = key.split('.') as [string, string];
      return customIdFor(capability, property);
    });
  const keep = new Set(wanted);
  return installed.filter(
    (id) => !keep.has(id) && bases.some((base) => id === base || variantBaseOf(id) === base),
  );
}

/** The Homey shape a looked-up read takes, shared by the generator and the binding. */
export const LOOKUP_SHAPE: Shape = { type: 'enum', uiComponent: 'picker', insights: false };

/**
 * The option domain a runtime-catalog capability SHIPS with, before a device widens it.
 *
 * Homey renders an enum capability from the `values` in its definition, and the generator refuses one
 * with an empty domain — but this domain only exists once the account's gallery has been fetched. The
 * seed is the one entry that is always true: the light reports `0` when no effect is playing, so `"0"`
 * has to be in the domain for that state to be publishable at all, and it is the honest value for a
 * device whose catalog has not arrived yet.
 *
 * `title` is English-only, like every other generated capability label in this app. The runtime domain
 * localises this entry — see `app.lightEffectDomain`.
 */
export const CATALOG_SEED: readonly CapabilityOption[] = [{ id: '0', title: { en: 'None' } }];

/**
 * One entry in an enum capability's option domain, in the shape Homey's `values` takes.
 *
 * The same shape in the manifest and at runtime: `title` is a translation object Homey resolves
 * against the viewer's language, falling back to `en`. A vendor-supplied catalog name has exactly one
 * form, so it goes under `en` and shows in every language.
 */
export interface CapabilityOption {
  id: string;
  title: { en: string };
}

/** The catalog id a light reports when no effect is playing — the {@link CATALOG_SEED} entry's id. */
export const NO_CATALOG_ENTRY = '0';

/**
 * Distinct display labels for a light-effect gallery, keyed by catalog id.
 *
 * eufy's gallery is scanned across a whole id band that backs the vendor app's category tabs, and the
 * SAME effect name occurs at several ids — the vendor lists one scene under more than one tab. Ids are
 * unique (the SDK dedupes on `lightId`), so nothing here is a true duplicate, but the picker renders
 * TITLES: a gallery with four entries called "Rainbow" shows four identical rows, and a person cannot
 * tell which one they are choosing. That is what this fixes.
 *
 * DISAMBIGUATE, never drop. Two ids sharing a name may still play differently, and the picker has to
 * carry every id the capability can hold — dropping one would make the light reporting it fall back to
 * a bare `Effect <id>`, which is the very thing the gallery name exists to avoid. So a colliding name
 * keeps its entry and takes the catalog id as a suffix: `Rainbow (10450)`. Two disambiguated labels can
 * never collide, because the id in them is unique.
 *
 * Only names that ACTUALLY collide are suffixed — a gallery where "Aurora" occurs once shows "Aurora",
 * not "Aurora (10123)". Collision is judged case- and space-insensitively, because two rows differing
 * only in capitalisation read as duplicates to the person scrolling them.
 *
 * The id is the suffix rather than an ordinal ("Rainbow 1", "Rainbow 2") because it is STABLE: an
 * ordinal renumbers when the gallery changes, so a Flow card a person set up last month would quietly
 * name a different effect. The option ID is untouched either way — only the label moves — so nothing
 * already stored against an effect breaks.
 *
 * An entry with no usable name (absent, or the empty string the catalog sometimes carries — which `??`
 * alone would have let through as a blank row) falls back to `Effect <id>`, already unique.
 */
export function effectLabels(
  entries: readonly { lightId: number; name?: string }[],
): Map<number, string> {
  const seen = new Map<string, number>();
  for (const e of entries) {
    const named = e.name?.trim();
    if (!named) continue;
    const key = named.toLowerCase();
    seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  const labels = new Map<number, string>();
  for (const e of entries) {
    const named = e.name?.trim();
    if (!named) labels.set(e.lightId, `Effect ${e.lightId}`);
    else if ((seen.get(named.toLowerCase()) ?? 0) > 1) labels.set(e.lightId, `${named} (${e.lightId})`);
    else labels.set(e.lightId, named);
  }
  return labels;
}

/** How many light effects an effect picker offers at once. Homey's list is bounded, and a long one is slow to read. */
const MAX_EFFECT_CHOICES = 50;

/**
 * The light-effect rows an effect picker offers — the *Play a light effect* Flow card's and the light
 * widget's favourites — by the gallery's own names and nothing else.
 *
 * Only BUILDABLE entries: `setEffect` refuses a catalog entry whose definition it cannot turn into
 * wire fields, so offering one would let the user pick something that then fails.
 *
 * The gallery repeats a name across ids (the vendor lists one scene under several tabs) and carries
 * entries with no name at all. A picker that showed every id would have to tell the repeats apart by a
 * number or a colour code, and neither means anything to the person choosing. So a name is offered
 * once, as its first buildable entry in gallery order; an unnamed entry is not offered; no row carries
 * a description; and matching is on the name alone. The row's `id` is the `lightId` `setEffect` takes,
 * as a string — the Flow card's run passes it through `Number()`, so a Flow saved against any id of a
 * repeated name, or before this rule, still plays what it played.
 *
 * The device's own effect picker is not built from this: it has to carry every id the light can report
 * as running, which is why it keeps {@link effectLabels}.
 */
export function namedEffectChoices(
  effects: readonly { lightId: number; name?: string; buildable?: boolean }[],
  query: string,
): { id: string; name: string }[] {
  const wanted = query.trim().toLowerCase();
  const seen = new Set<string>();
  const out: { id: string; name: string }[] = [];
  for (const effect of effects) {
    const name = effect.name?.trim();
    if (!effect.buildable || !name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (wanted && !key.includes(wanted)) continue;
    out.push({ id: String(effect.lightId), name });
    if (out.length === MAX_EFFECT_CHOICES) break;
  }
  return out;
}

/**
 * An option domain as one comparable string — what an installed domain is compared against.
 *
 * Ids, their order, AND their titles. `setCapabilityOptions` is documented as expensive enough that it
 * should not run for a difference nobody can see — but a title IS what the picker shows, so a domain
 * whose labels changed is a different picker even when it carries the same ids in the same order.
 *
 * Ids alone was the earlier rule, and it silently withheld exactly this fix: disambiguating duplicate
 * gallery names rewrites titles and touches no id, so every device that already had a domain installed
 * compared equal and kept rendering its identical rows. The separators are control characters so they
 * cannot occur inside a catalog id or a vendor name.
 */
export function domainKey(values: readonly { id?: string; title?: { en?: string } }[]): string {
  return values.map((v) => `${v.id}\u0001${v.title?.en ?? ''}`).join('\u0000');
}

/** {@link domainKey} of the domain already installed in a capability's options, which may carry none. */
export function installedDomain(
  options: { values?: readonly { id?: string; title?: { en?: string } }[] } | undefined,
): string {
  return domainKey(options?.values ?? []);
}

/**
 * Narrow a {@link CommandEntry} to the verbs THIS device installed.
 *
 * Answers `undefined` when it installed none — the control is then not offered at all, rather than
 * offered and failing on every value.
 */
function commandFor(entry: CommandEntry, installed: ReadonlySet<string>): Binding['command'] | undefined {
  if (!entry.methods.some((m) => installed.has(m))) return undefined;
  return (value, current) => entry.pick(value, current).find((m) => installed.has(m));
}

/**
 * The Homey capabilities a write reaches through an SDK verb rather than a stored property.
 *
 * Homey declares these setable, so its own tile control and its built-in Flow cards write them
 * whether or not a listener is registered — and with none, the person gets Homey's bare "Missing
 * Capability Listener" instead of the robot doing anything.
 */
export const COMMAND_CAPABILITIES: ReadonlySet<string> = new Set(
  Object.values(STANDARD).flatMap((entry) => (entry.command ? [entry.id] : [])),
);

/** The Homey capabilities a STANDARD mapping writes through. */
const STANDARD_WRITES: ReadonlySet<string> = new Set(
  Object.values(STANDARD).flatMap((entry) => (entry.writable ? [entry.id] : [])),
);

/**
 * The installed capabilities a press can reach before this run has bound them.
 *
 * Homey keeps a device's capabilities from the last run, and a control it declares setable accepts a
 * press whether or not a listener is registered — with none, the person gets Homey's bare "Missing
 * Capability Listener". A capability is bound only once the device describes the read behind it,
 * which can be well after start, or not at all on a run where the cloud has not reported that param.
 * Every installed setable capability is therefore listened to from the start, and the write path
 * routes a press once a binding exists and refuses it with a sentence until then.
 *
 * Setable is the generated definition's own `setable`, and STANDARD's `writable` for Homey's own ids.
 * {@link SNAPSHOT_CAPABILITY} is a button with a listener of its own, and is left to it.
 */
export function awaitedWrites(
  installed: readonly string[],
  definitions: Readonly<Record<string, { setable?: boolean } | undefined>> | undefined,
): string[] {
  return installed.filter(
    (id) => id !== SNAPSHOT_CAPABILITY && (definitions?.[id]?.setable === true || STANDARD_WRITES.has(id)),
  );
}

/**
 * A command capability's write route, resolved from the verbs alone.
 *
 * The verbs are installed by the device's family, while the binding {@link capabilitiesFor} builds also
 * needs the READ the capability displays — and a robot that has not re-reported its activity since the
 * app started has the verbs and no such read. Answers `undefined` when the device installed none of the
 * verbs, exactly as {@link commandFor} does.
 */
export function commandBindingFor(manifest: ActionManifest, id: string): Binding | undefined {
  for (const [key, entry] of Object.entries(STANDARD)) {
    if (entry.id !== id || !entry.command) continue;
    const [capability, property] = key.split('.') as [string, string];
    const detail = manifest.details.find((d) => d.capability === capability);
    const command = detail && commandFor(entry.command, callableActions(detail));
    if (command) return { id, standard: true, writable: true, capability, property, command };
  }
  return undefined;
}

/**
 * Bridge the gap between how the SDK stores a value and what Homey will accept.
 *
 * The two disagree in one place that matters, and it fails silently: the SDK coerces an `enum` to a
 * NUMBER, while a generated Homey enum capability declares its option ids as STRINGS (they are JSON
 * object keys). `setCapabilityValue(id, 0)` against ids of `"0"` and `"1"` is rejected, and because
 * the call is caught and logged the only symptom is a dropdown that never fills in.
 *
 * The number case is the same class of bug one step further out: the SDK keeps a non-numeric wire
 * value as its raw string rather than lie-casting to NaN, so a misreporting device would hand Homey
 * a string for a number capability. Dropping it beats pushing a value Homey will refuse.
 */
function coercionFor(shape: Shape, read: Read): Pick<Binding, 'read' | 'write'> {
  if (shape.type === 'enum') {
    // Written back as a number unless the domain says otherwise, matching the SDK's own coercion.
    const numeric = !read.values?.length || read.values.every((v) => typeof v === 'number');
    return {
      read: ((v: unknown) => (v === undefined || v === null ? undefined : String(v))) as Binding['read'],
      write: ((v: unknown) => (numeric ? Number(v) : String(v))) as Binding['write'],
    };
  }

  if (shape.type === 'number') {
    return {
      read: ((v: unknown) => {
        const n = typeof v === 'number' ? v : Number(v);
        return Number.isFinite(n) ? n : undefined;
      }) as Binding['read'],
    };
  }

  if (shape.type === 'string') {
    return {
      read: ((v: unknown) => {
        if (typeof v === 'string') return v;
        // A number or a boolean has an honest text form; a structure does not. The doorbell's
        // `notificationMode` is the live case: the SDK types it `string` because the device reports
        // the config WHOLE and nothing decodes it, but a param the dictionary declares JSON-encoded
        // is stored as a DECODED OBJECT. Homey then rejects it on every refresh forever, and
        // `JSON.stringify` would only replace that with a config dump on the user's tile.
        if (typeof v === 'number' || typeof v === 'boolean') return String(v);
        return undefined;
      }) as Binding['read'],
    };
  }

  return {};
}

/**
 * The button that takes a still — this app's own control, on a device that can produce one.
 *
 * Not a property the camera holds, so nothing in the SDK's manifest declares it and no pass over the
 * reads could find it: the *Take a snapshot* Flow card has always been the only way to ask for one,
 * and a card is the wrong place for something somebody wants while looking at the camera. The button
 * runs exactly the same work (`runClientAction('snapshot')`) — open the camera briefly, keep the
 * still, tell Homey the Snapshot image changed — so the two surfaces cannot drift.
 *
 * MOMENTARY, so the definition is `getable: false`: there is no "snapshot state" to read back, which
 * is the trap the RTSP publish switch fell into (it showed a value nothing kept current). A press is
 * the whole of it.
 *
 * Installed from EVIDENCE like everything else: the `camera` capability has to publish `live`, the
 * pull a still is decoded from. A camera that cannot deliver frames gets no button rather than one
 * that answers "not available" — the rule this app's capability set exists to keep. The rare camera
 * with no `live` but a station already serving RTSP can still produce a picture (see `canSnapshot`),
 * and keeps the Flow card; it is the one case where the card reaches further than the button.
 */
export const SNAPSHOT_CAPABILITY = 'eufy_snapshot';

/** The SDK member a still is pulled from — the evidence {@link SNAPSHOT_CAPABILITY} is gated on. */
const SNAPSHOT_SOURCE = { capability: 'camera', action: 'live' } as const;

/**
 * The marker that says this device can actually pan and tilt.
 *
 * Not a control and not a reading — it carries no UI component and nothing ever writes it. It exists
 * because a Homey Flow card is declared STATICALLY per driver, and the only thing its device argument
 * can be narrowed by is a CAPABILITY. So without an id to name, *Pan left* and *Tilt up* are offered
 * on every device in the camera and doorbell tiles — a fixed floodlight cam, a wired doorbell — and
 * the first thing a user learns about them is that they do nothing. Spelling "this one moves" as a
 * capability is what lets the generated cards carry `capabilities=eufy_ptz` and disappear everywhere
 * else.
 *
 * Installed from EVIDENCE like everything else, and the evidence is the SDK's own: the `ptz` module
 * lands on a device only when its detection spec matches (vendor device type, reported preset params,
 * or a confirmed pan-tilt model code), so a device that publishes the movement verbs is one the SDK
 * has decided can move. Nothing here re-derives that — see `ptz.ts` in the SDK for the decision.
 *
 * The PTZ readouts stay withheld (see {@link WITHHELD}); this is not one of them coming back. There
 * is no state behind it at all, which is why it gets no binding and no tile row.
 */
export const PTZ_CAPABILITY = 'eufy_ptz';

/**
 * The marker that says this camera is its own station — it connects without a HomeBase.
 *
 * A marker for the same reason {@link PTZ_CAPABILITY} is one: a Flow card's device argument can be
 * narrowed by capability and nothing else, and the Restart card belongs only on these devices. A
 * restart goes to the station that owns the P2P session, so on a camera attached to a HomeBase the
 * SDK refuses it rather than restart the base; without the marker every such camera would be offered
 * a card that can only fail.
 *
 * The evidence is the SDK's own: `deviceState(sn).stationSn` is the station it keys the device's
 * session under, which is the device itself when it has no parent — the same key its restart is
 * gated on. No state behind it, so no binding and no tile row.
 */
export const STANDALONE_CAPABILITY = 'eufy_standalone';

/** The SDK capability whose guard-mode picker {@link offersGuardMode} gates. */
const GUARD_MODE_SOURCE = 'arming';

/**
 * Whether this unit's guard mode is a control worth showing: a station with at least one device
 * attached to it, or a device that is its own station.
 *
 * A HomeBase with nothing behind it guards nothing, so its picker is a mode with no effect. A device
 * attached to a HomeBase is armed BY that HomeBase, so a picker on the device itself is a second
 * control for the station's one mode. A standalone device — the SDK keys its session under its own
 * serial — is the station, and keeps the picker.
 *
 * Attached is the same topology test {@link stationsOf} makes: some OTHER device on the account names
 * this one as its `stationSn`.
 *
 * @param codec the SDK codec — a `station` is judged by what is attached, everything else by
 *   whether it stands alone
 * @param standalone whether the SDK keys this device's session under its own serial
 * @param devices every device on the account, or `undefined` when the list could not be read
 * @returns `undefined` when the evidence for the answer is missing, which callers read as "don't gate"
 */
export function offersGuardMode(
  sn: string,
  codec: string | undefined,
  standalone: boolean | undefined,
  devices: readonly { sn: string; stationSn?: string }[] | undefined,
): boolean | undefined {
  if (codec !== 'station') return standalone;
  return devices ? stationsOf(devices).includes(sn) : undefined;
}

/** The SDK verbs {@link PTZ_CAPABILITY} is gated on — the four the pan and tilt cards drive. */
const PTZ_SOURCE = { capability: 'ptz', actions: ['left', 'right', 'up', 'down'] } as const;

/**
 * The markers a card is narrowed by, with the SDK verb each is gated on. Markers for the same reason
 * {@link PTZ_CAPABILITY} is one: the SDK offers a verb only where the device has the function, and a card
 * is declared for the whole tile. `without` names a verb whose presence rules the marker out: a drop box
 * opens and cannot be locked, where a lock does both.
 */
export const CARD_MARKERS: Readonly<Record<string, { capability: string; action: string; without?: string }>> = {
  eufy_mop_dock: { capability: 'vacuum_dock', action: 'washMops' },
  eufy_dust_dock: { capability: 'vacuum_dock', action: 'emptyDust' },
  eufy_smart_follow: { capability: 'vacuum_clean', action: 'stopSmartFollow' },
  eufy_auto_lock: { capability: 'lock', action: 'setAutoLock' },
  eufy_passcodes: { capability: 'lock', action: 'addPasscode' },
  eufy_lid: { capability: 'lock', action: 'unlock', without: 'lock' },
  eufy_zoom: { capability: 'ptz', action: 'zoom' },
  eufy_mode_notifications: { capability: 'arming', action: 'setDeviceNotification' },
  eufy_station_alarm: { capability: 'siren', action: 'trigger' },
  eufy_rgbcw: { capability: 'smart_light', action: 'setColorRgbcw' },
};

/**
 * The details with every read marked writable whose setter this device publishes on ANOTHER capability.
 *
 * `describe()` calls a read writable only when its setter sits on the same bound object, so a doorbell's
 * `ringtoneVolume` arrives read-only although `audio` publishes `setRingtoneVolume` for it.
 */
function withSettersElsewhere(details: readonly Detail[]): Detail[] {
  const settable = new Set(
    details.flatMap(({ capability, actions = [] }) =>
      writeOnlyMembers(capability)
        .filter((wo) => actions.some((a) => a.name === wo.setter))
        .map((wo) => wo.member),
    ),
  );
  return details.map((detail) => ({
    ...detail,
    reads: detail.reads?.map((read) => (settable.has(read.property) ? { ...read, writable: true } : read)),
  }));
}

/**
 * The properties this device READS and can also write by name, across every capability it describes.
 *
 * A write-only member is a control only where nothing else on the device is. The SDK splits some
 * controls across two modules — a doorbell's `ringtoneVolume` is READ by `doorbell` (1708 leaks onto
 * non-doorbell cameras, so only that capability may claim the read) and WRITTEN by `audio`'s
 * write-only member of the same name. The read becomes a writable row ({@link withSettersElsewhere}), because
 * `setProperty` resolves the name to `audio`'s write; installing the write-only member as well gave the same doorbell
 * two "Ringtone Volume" sliders driving one wire. So the write-only pass skips any member named here.
 *
 * Gated the way the reads loop gates a row — withheld and tile-scoped reads never become one — and on
 * the read being writable at all, so a unit whose read is read-only keeps the write-only control.
 */
function writableReadProperties(details: readonly Detail[], tile?: Tile): Set<string> {
  const out = new Set<string>();
  for (const detail of details) {
    for (const read of detail.reads ?? []) {
      if (!read.writable || !hasWriteRoute(read.property)) continue;
      if (isWithheld(detail.capability, read.property) || !isOfferedOnTile(tile, detail.capability, read.property)) continue;
      out.add(read.property);
    }
  }
  return out;
}

/**
 * The installed write-only capabilities a READ on this device now carries, to take off the device.
 *
 * The fifth exception to a reconcile that only adds — the cleanup half of {@link writableReadProperties}.
 * A doorbell paired before that rule carries `eufy_audio_ringtonevolume` beside the read's
 * `eufy_doorbell_ringtonevolume`, and a pass that no longer wants it would otherwise leave it there for
 * good. Named only when another binding of this pass publishes the same property, so a write-only row
 * that is merely not described yet is untouched. The definition stays in the manifest — the member
 * still exists, and other units can still be offered it — which is what lets Homey accept the removal.
 */
export function shadowedInstalled(installed: readonly string[], bindings: ReadonlyMap<string, Binding>): string[] {
  const bound = new Set([...bindings.values()].map((b) => b.property));
  const shadowed = new Set<string>();
  for (const capability of Object.keys(CAPABILITY_MODULES)) {
    for (const wo of writeOnlyMembers(capability)) {
      const id = customIdFor(wo.capability, wo.member);
      if (!bindings.has(id) && bound.has(wo.member)) shadowed.add(id);
    }
  }
  return installed.filter((id) => shadowed.has(id));
}

/**
 * Every Homey capability a device should carry, derived from its manifest.
 *
 * Sub-capabilities (`measure_battery.dock`) are not generated here: a duplicate standard id is
 * dropped, first-wins, because two SDK properties mapping to one Homey capability means the table
 * above is wrong, not that the device has two of that thing.
 *
 * @param manifest the result of `device.describe()`. `details` is the substance; `capabilities` is
 *   read only for the ones that describe no detail at all — a module that binds no surface, whose
 *   detections would otherwise reach this app by no route. See the surface-less block below.
 * @param tile the pairing tile the device is paired under, for the properties whose meaning is
 *   confined to some of them ({@link TILE_SCOPED}). Omitted keeps every property, which is what a
 *   caller holding a bare manifest and no device wants.
 * @param domains what the unit says it accepts for a {@link DEVICE_DOMAINS} read, and the ids it
 *   already carries — which decide the variant it is installed under ({@link domainVariantId}).
 *   Omitted installs the base id, which is what a caller with no device in hand wants.
 * @param standalone whether the SDK keys this device's session under its own serial — see
 *   {@link STANDALONE_CAPABILITY}. Omitted installs no marker, which is what a caller with no device
 *   state in hand wants.
 * @param decodesStills whether this host can decode a still at all — `false` on Homey Cloud, which
 *   spawns no `ffmpeg`, so no camera there gets the {@link SNAPSHOT_CAPABILITY} button. Omitted keeps
 *   the button wherever the device evidences it.
 * @param guardMode whether this unit's guard mode is offered — see {@link offersGuardMode}. Only
 *   `false` withholds the picker; omitted keeps it wherever the device evidences it.
 */
export function capabilitiesFor(
  manifest:
    | Pick<DeviceManifest, 'details' | 'capabilities' | 'sn'>
    | { details?: readonly Detail[]; capabilities?: readonly string[]; sn?: string },
  tile?: Tile,
  domains?: DeviceDomains,
  standalone?: boolean,
  decodesStills = true,
  guardMode?: boolean,
): {
  capabilities: string[];
  bindings: Map<string, Binding>;
  skipped: string[];
  unmatched: string[];
} {
  const capabilities: string[] = [];
  const bindings = new Map<string, Binding>();
  const skipped: string[] = [];
  /** Per-product reads whose option list matched no list in the SDK's catalog, with the list and the id given. */
  const unmatched: string[] = [];
  const details = withSettersElsewhere((manifest.details ?? []) as readonly Detail[]);
  const controlledByRead = writableReadProperties(details, tile);

  for (const detail of details) {
    if (guardMode === false && detail.capability === GUARD_MODE_SOURCE) continue;
    const installed = callableActions(detail);
    const declared = declaredActions(detail);
    for (const read of detail.reads ?? []) {
      // Withheld on purpose, so it is not a skip to report: `skipped` is what the device offered and
      // this app could not render, and a line there is a prompt to go and fix something.
      if (isWithheld(detail.capability, read.property)) continue;
      // Nor is a property this tile does not present a skip: it is real and readable, and belongs to
      // another kind of device. See {@link TILE_SCOPED}.
      if (!isOfferedOnTile(tile, detail.capability, read.property)) continue;
      const resolved = resolveRead(detail.capability, read, installed, declared);
      if (!resolved) {
        skipped.push(`${detail.capability}.${read.property}`);
        continue;
      }
      if (PRODUCT_DOMAINS.has(`${detail.capability}.${read.property}`) && !resolved.standard) {
        const domain = Object.keys(read.labels ?? {});
        const variant = productVariant(detail.capability, read.property, domain);
        resolved.id = variant.id;
        if (!variant.exact) unmatched.push(`${detail.capability}.${read.property} [${domain.join(',')}] → ${variant.id}`);
      }
      const field = deviceDomainFor(detail.capability, read.property);
      if (field && domains && !resolved.standard) {
        const domain = Object.keys(read.labels ?? {});
        resolved.id = domainVariantId(
          resolved.id,
          domain,
          domains.supported(detail.capability, field),
          domains.installed,
        );
      }
      if (!bindings.has(resolved.id)) {
        // A GENERATED capability whose setter accepts less than its read reports goes read-only, and the
        // narrower domain is recorded for the Flow card instead — the same trade the `alsoCustom` branch
        // below makes, and it belongs on both paths. It only ever ran down there because guard mode was
        // the one narrowed property in the app and it was `alsoCustom`; when that mapping went away the
        // rule would have silently stopped applying to the next narrowed property, whose picker would
        // then offer options the device refuses. Standard ids are untouched: `resolveRead` already asks
        // the STANDARD entry what it accepts.
        const narrowed = !resolved.standard && writeIsNarrowed(detail, read);
        bindings.set(resolved.id, {
          ...resolved,
          ...(narrowed ? { writable: false, setValues: setterValues(detail, read) } : {}),
          capability: detail.capability,
          property: read.property,
          ...boundRead(detail, read),
        });
        capabilities.push(resolved.id);
      }

      // A property whose domain is wider than its Homey capability also gets the generated one, so
      // the states the standard capability cannot express stay visible.
      if (!STANDARD[`${detail.capability}.${read.property}`]?.alsoCustom) continue;
      const customId = customIdFor(detail.capability, read.property);
      // Read-only where the setter accepts less than the read reports — the generated file is
      // `setable: false` for the same reason, and a listener on it would never fire. The write is not
      // LOST, though: the narrower domain is recorded so a Flow card can offer exactly it.
      const narrowed = writeIsNarrowed(detail, read);
      const canWrite = Boolean(read.writable) && hasWriteRoute(read.property);
      const writable = canWrite && !narrowed;
      const shape = shapeOf({ type: read.type, writable, kind: read.kind });
      if (bindings.has(customId) || !shape) continue;
      bindings.set(customId, {
        id: customId,
        standard: false,
        writable,
        ...(canWrite && narrowed ? { setValues: setterValues(detail, read) } : {}),
        // The same coercion the primary binding gets. Without it the SDK's numeric enum value is
        // pushed at a capability whose option ids are strings, Homey rejects it, and the picker
        // simply never fills in — the failure this generated capability existed to prevent.
        ...coercionFor(shape, read),
        capability: detail.capability,
        property: read.property,
        ...boundRead(detail, read),
      });
      capabilities.push(customId);
    }

    // Write-only members, which the reads above cannot see: no getter, no ReadDescriptor, and absent
    // from the flat property schema too. The device says it has one by publishing its setter.
    const setters = new Set((detail.actions ?? []).map((a) => a.name));
    for (const wo of writeOnlyMembers(detail.capability)) {
      if (!setters.has(wo.setter) || isWithheld(wo.capability, wo.member)) continue;
      if (!isOfferedOnTile(tile, wo.capability, wo.member)) continue;
      if (controlledByRead.has(wo.member)) continue;
      const id = customIdFor(wo.capability, wo.member);
      const shape = shapeOf(wo.read);
      if (bindings.has(id) || !shape) continue;
      bindings.set(id, {
        id,
        standard: false,
        writable: true,
        ...coercionFor(shape, wo.read),
        capability: wo.capability,
        property: wo.member,
        setter: { method: wo.setter, arg: wo.arg },
      });
      capabilities.push(id);
    }

    // A control this unit can be driven on but not read. `bindings.has(id)` is what keeps this from
    // ever competing with the reads loop: where the getter DID install, it has already claimed the id
    // with a binding that can publish, and this leaves it alone.
    for (const d of drivableWithoutRead(detail.capability)) {
      if (bindings.has(d.id) || !setters.has(d.setter)) continue;
      if (isWithheld(d.capability, d.property) || !isOfferedOnTile(tile, d.capability, d.property)) continue;
      // A generated capability needs the same shaping every other one gets — a picker stores its option
      // id as a STRING and the SDK's setter takes the wire integer, so without the coercion the write
      // would send "2" where the device expects 2. A standard id keeps the STANDARD entry's transforms.
      const shape = d.read && shapeOf(d.read);
      if (d.read && !shape) continue;
      bindings.set(d.id, {
        id: d.id,
        standard: d.standard,
        writable: true,
        ...(d.read && shape ? coercionFor(shape, d.read) : {}),
        capability: d.capability,
        property: d.property,
        // The bound SETTER, not a property write: with no getter there is no entry in the flat
        // property namespace for `setProperty` to resolve a name against.
        setter: { method: d.setter, arg: d.arg },
        driveOnly: true,
      });
      capabilities.push(d.id);
    }

    // Detections. These are push events with no state behind them, so they get a capability and NO
    // binding: there is no property to publish from, and `refresh()` must not touch what the latch
    // owns. See lib/detection.ts.
    for (const id of alarmIdsForEvents(detail.events ?? [])) {
      if (bindings.has(id) || capabilities.includes(id)) continue;
      capabilities.push(id);
    }
  }

  // The detections of a capability the device HAS but that describes nothing.
  //
  // `describe().details` is built from the LIVE BOUND OBJECTS, so a module with no members and no
  // actions is bound to nothing and contributes no descriptor — and its events therefore reach the
  // loop above through no route at all. `person_detection` is that module: a person is a push event
  // and no owned camera reports a detection-enable or detected-state param, so when the SDK stopped
  // carrying the two guessed properties the whole capability fell out of `details`, taking
  // `personDetected` and `strangerDetected` with it. That is what took `eufy_detect_person` off every
  // camera and doorbell — and with it the sensor row, Insights, and (since each detection card is
  // filtered on its own capability) the "A person was detected" Flow card.
  //
  // This reads no param and re-derives no device fact. `describe().capabilities` is the SDK saying
  // this unit has the capability, and the module's `events[].emit` is the SDK saying what that
  // capability emits. Restricted to capabilities `details` does not mention, so wherever there IS a
  // descriptor its per-device event list still wins — the static list must never override evidence.
  const described = new Set(details.map((d) => d.capability));
  for (const capability of manifest.capabilities ?? []) {
    if (described.has(capability)) continue;
    for (const id of alarmIdsForEvents(eventsOf(capability))) {
      if (bindings.has(id) || capabilities.includes(id)) continue;
      capabilities.push(id);
    }
  }

  // The SDK names lock()/unlock() as the writes behind its `locked` read, so Homey's own `locked` — one
  // boolean both ways — is installed from the two verbs (writable via the command below). Its state is
  // the SDK's `locked` read, and the `lockState` event sets it at once — see device-base.
  if (!bindings.has('locked')) {
    for (const detail of details) {
      if (detail.capability !== 'lock') continue;
      const verbs = callableActions(detail);
      if (!verbs.has('lock') || !verbs.has('unlock')) continue;
      bindings.set('locked', {
        id: 'locked',
        standard: true,
        writable: true,
        capability: 'lock',
        property: 'locked',
        // A write is a verb, not a property set: true → lock, false → unlock.
        command: (value) => (value === 'true' ? 'lock' : 'unlock'),
      });
      capabilities.push('locked');
      break;
    }
  }

  // Colour on a smart light is the `setColor` verb, not a property: the SDK takes RGB and reports no
  // authoritative colour back. So install Homey's `light_hue` + `light_saturation` from the verb (only
  // colour-capable models publish it), set together via the colour listener in device-base and shown
  // as the last value set — see lib/color.ts. Brightness stays on `dim`; `setColor` preserves it.
  //
  // The test is that the verb is PUBLISHED, not that it is in `callableActions` — which it can never
  // be, and this cost the colour wheel entirely. `callableActions` means "takes no arguments", the
  // rule for a control that carries no value of its own; `setColor` takes one, and the SDK publishes
  // no argument spec for it (a `method` member's arguments derive from arity, and only a nullary one
  // derives as `[]`). So the verb is here, the device does have colour, and the app supplies the
  // argument itself — the same shape as the effect card, and why the colour listener calls the bound
  // method directly rather than going through `runAction`.
  for (const detail of details) {
    if (detail.capability !== 'smart_light' || !(detail.actions ?? []).some((a) => a.name === 'setColor')) continue;
    // The white channels are what a colour temperature is made of; `light_mode` is Homey's switch between the two.
    const whites = declaredActions(detail).has('setColorRgbcw');
    for (const id of ['light_hue', 'light_saturation', ...(whites ? ['light_temperature', 'light_mode'] : [])]) {
      if (bindings.has(id)) continue;
      bindings.set(id, { id, standard: true, writable: true, capability: 'smart_light', property: id, color: true });
      capabilities.push(id);
    }
    break;
  }

  // The app's own per-device preferences, which no property describes — see lib/preferences.ts. Each
  // is installed from the same evidence that makes it mean anything, which is what a driver setting
  // could not do: Homey's settings schema is static per driver, so every device in a tile carries
  // every row it declares — a sensor that detects nothing was shown a detection reset time, and every
  // camera a live-video source whether or not anything could serve it.
  //
  // Last, after everything a property or an event contributes, so the preference sits at the end of
  // the list rather than interleaved among the alarms that decided it.
  //
  // Neither of the app's own preferences is here any more: live video and the detection latch are
  // driver settings again, on the tiles whose devices have them. Both gates selected a WHOLE tile —
  // `camera` is a codec baseline, and every device on the camera, doorbell and sensor tiles carries a
  // detection alarm — so a static row reaches exactly the same devices and, unlike a runtime add,
  // cannot fail to appear. See lib/preferences.ts.

  // The snapshot button. A capability and NO binding, like a detection: there is no property behind
  // it, so `refresh()` has nothing to publish and the press is handled by the listener
  // `EufyCameraDevice` registers. See {@link SNAPSHOT_CAPABILITY} for what gates it.
  if (
    decodesStills &&
    (tile === undefined || CAMERA_TILES.includes(tile)) &&
    details.some(
      (d) =>
        d.capability === SNAPSHOT_SOURCE.capability &&
        (d.actions ?? []).some((a) => a.name === SNAPSHOT_SOURCE.action),
    )
  ) {
    capabilities.push(SNAPSHOT_CAPABILITY);
  }

  // The pan-tilt marker. A capability and NO binding, for the same reason the snapshot button has
  // none: there is no property behind it. See {@link PTZ_CAPABILITY} for what it is for.
  if (
    details.some(
      (d) =>
        d.capability === PTZ_SOURCE.capability &&
        PTZ_SOURCE.actions.every((name) => declaredActions(d).has(name)),
    )
  ) {
    capabilities.push(PTZ_CAPABILITY);
  }

  for (const [id, { capability, action, without }] of Object.entries(CARD_MARKERS)) {
    // shortcut: the SDK gives a SmartSafe a door lock's auto-lock, which nobody has seen one take; drop this
    // once a safe is confirmed to, or the SDK stops offering it.
    if (id === 'eufy_auto_lock' && manifest?.sn?.startsWith('T740')) continue;
    // A camera writes a table holding itself alone, which on a HomeBase would replace every other device's.
    if (id === 'eufy_mode_notifications' && tile !== 'station' && !standalone) continue;
    // Only the station's alarm cards are filtered on it.
    if (id === 'eufy_station_alarm' && tile !== 'station') continue;
    const has = (d: Detail, name: string): boolean => declaredActions(d).has(name);
    if (details.some((d) => d.capability === capability && has(d, action) && !(without && has(d, without)))) capabilities.push(id);
  }

  // The standalone marker. A capability and NO binding, like the pan-tilt marker. See
  // {@link STANDALONE_CAPABILITY} for what it is for.
  if (standalone && tile !== undefined && CAMERA_TILES.includes(tile)) capabilities.push(STANDALONE_CAPABILITY);

  // Persistent low-battery alarm. eufy reports a battery level but, for most devices, no low-battery
  // flag — so `alarm_battery` is DERIVED from the level (self-clearing when charged) and driven off the
  // `measure_battery` binding rather than one of its own. Skipped when the device already maps
  // `alarm_battery` directly (a sensor's `batteryLow`), which is authoritative and needs no synthesis.
  if (!capabilities.includes('alarm_battery')) {
    const level = bindings.get('measure_battery');
    if (level) {
      level.derive = { id: 'alarm_battery', from: (raw) => Number(raw) <= LOW_BATTERY_PERCENT };
      capabilities.push('alarm_battery');
    }
  }

  return { capabilities, bindings, skipped, unmatched };
}

/** How long a device describes itself in one run before an installed row it never described is taken off. */
export const UNSEEN_AFTER_MS = 15 * 60_000;

/** The {@link UNSEEN_AFTER_MS} window as a device's store keeps it across restarts. */
export interface StoredUnseenWindow {
  /** Every capability a pass of the window asked for. */
  seen: string[];
  /** How long the device has been describing itself in the window, summed over the runs it spans. */
  elapsedMs: number;
}

/**
 * The window a run continues: the stored one's seen set, and its start moved back by the time already spent,
 * so a run cut short by a restart does not begin the window again. A fresh window where nothing is stored, or
 * what is stored has not this shape.
 */
export function resumeUnseenWindow(stored: unknown, now: number): { seen: Set<string>; boundSince: number } {
  const window = stored as Partial<StoredUnseenWindow> | undefined;
  const valid =
    Array.isArray(window?.seen) &&
    window.seen.every((id) => typeof id === 'string') &&
    typeof window?.elapsedMs === 'number' &&
    window.elapsedMs >= 0;
  return valid
    ? { seen: new Set(window.seen), boundSince: now - Math.min(window.elapsedMs!, UNSEEN_AFTER_MS) }
    : { seen: new Set(), boundSince: now };
}

/** What to store for the window at `now`: the window while it runs, `undefined` once it has passed. */
export function unseenWindowToStore(
  seen: ReadonlySet<string>,
  boundSince: number,
  now: number,
): StoredUnseenWindow | undefined {
  const elapsedMs = now - boundSince;
  return elapsedMs >= UNSEEN_AFTER_MS ? undefined : { seen: [...seen].sort(), elapsedMs };
}

/**
 * Whether the SDK holds `sn`'s state from its realtime reports alone.
 *
 * Such a device — a robot vacuum, a mower — is restated by nothing: the cloud poll does not carry its
 * data points, so a read exists only once the device has pushed the parameter behind it, and a robot
 * sitting on its dock pushes almost none of them. `undefined` client included: a device nothing can be
 * asked about is not one a quiet run is evidence against.
 */
export function describedByReportsAlone(
  client: { getMqttDevices(): readonly { sn: string }[] } | undefined,
  sn: string,
): boolean {
  return client === undefined || client.getMqttDevices().some((device) => device.sn === sn);
}

/**
 * The installed capabilities this run never saw the SDK describe, to take off the device.
 *
 * The one generic exception to a reconcile that only adds. A single pass is not evidence — a cold
 * start describes a fraction of the device (see {@link capabilityDiff}) — but a whole run is: every
 * row this app installs comes out of {@link capabilitiesFor}, so once a device has been describing
 * itself for {@link UNSEEN_AFTER_MS}, a row no pass of that run asked for is one the SDK no longer
 * offers for this unit. `seen` is the union of every pass's wanted set since `boundSince`, the first
 * pass of the window; nothing is named before the window has passed. A window spans restarts until it
 * passes ({@link resumeUnseenWindow}), so an app restarted more often than the window still sheds rows.
 *
 * A run is evidence only for a device something RESTATES. One described by its reports alone
 * ({@link describedByReportsAlone}) names nothing here however long the run: a docked robot that
 * reported one setting in six hours has not lost its state, its battery and its dock, and taking
 * `vacuumcleaner_state` off it takes Homey's own *Is docked* and *Return to dock* cards out of every
 * Flow that used them.
 */
export function unseenInstalled(
  installed: readonly string[],
  seen: ReadonlySet<string>,
  boundSince: number | undefined,
  now: number,
  reportsAlone: boolean,
): string[] {
  if (reportsAlone || boundSince === undefined || now - boundSince < UNSEEN_AFTER_MS) return [];
  return installed.filter((id) => !seen.has(id));
}

/**
 * What Homey should ADD to bring a device up to what it reports. Never what it should take away.
 *
 * Absence is not evidence. The manifest is built from what the device has reported SO FAR, and on a
 * cold start that is a fraction of the picture — a robot vacuum's data points arrive over secure MQTT
 * in pieces, so the first pass describes a handful of them. Reconciling that as a full diff stripped
 * a robot of twenty-two capabilities on every restart and made the owner watch them come back one at
 * a time. So a single pass never takes anything away: an id this app retires is taken off explicitly
 * (`RETIRED_PREFERENCES` in lib/preferences.ts), and a row the SDK stopped offering goes once a whole
 * run has not described it ({@link unseenInstalled}).
 *
 * Extracted so it can be tested without a Homey to run against — the reconciliation policy is the
 * part worth getting right, and `addCapability` is just how it is applied.
 */
export function capabilityDiff(current: Iterable<string>, wanted: Iterable<string>): { add: string[] } {
  const have = new Set(current);
  return { add: [...new Set(wanted)].filter((id) => !have.has(id)) };
}
