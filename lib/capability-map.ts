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

import type { Capability, DeviceManifest } from '@mega-yfue/eufy-sdk';

/**
 * What this app needs of a `ReadDescriptor` from `describe().details[].reads[]`.
 *
 * Declared structurally rather than imported: the SDK does not re-export the type from its barrel,
 * and naming only the fields actually read keeps a test able to pass a literal.
 */
export interface Read {
  property: string;
  type: 'bool' | 'number' | 'string' | 'enum' | string;
  writable: boolean;
  kind?: string;
  unit?: string;
  values?: readonly (string | number)[];
  labels?: Readonly<Record<string, string>>;
  description?: string;
}

/** One capability's slice of a device manifest, as far as this app reads it. */
export interface Detail {
  capability: Capability | string;
  reads?: readonly Read[];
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
  'contact.rssi': { id: 'measure_signal_strength' },
  'lock.rssi': { id: 'measure_signal_strength' },
  'keypad.rssi': { id: 'measure_signal_strength' },
  'vacuum_clean.rssi': { id: 'measure_signal_strength' },

  // --- detection ---------------------------------------------------------
  'person_detection.personDetected': { id: 'alarm_motion' },
  'contact.contact': { id: 'alarm_contact' },
  'leak.leakDetected': { id: 'alarm_water' },
  'smoke.smokeDetected': { id: 'alarm_smoke' },
  'co.coDetected': { id: 'alarm_co' },
  'siren.siren': { id: 'alarm_generic' },

  // --- actuation ---------------------------------------------------------
  'lock.locked': { id: 'locked', writable: true },
  'camera.enabled': { id: 'onoff', writable: true },
  'light.light': { id: 'onoff', writable: true },
  'smart_light.lightPower': { id: 'onoff', writable: true },
  'vacuum_clean.power': { id: 'onoff', writable: true },

  // Homey `dim` is 0..1; both eufy brightness properties are percentages.
  'light.brightness': {
    id: 'dim',
    writable: true,
    read: (v) => clamp01(v / 100),
    write: (v) => Math.round(clamp01(v) * 100),
  },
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
  // Deliberately NOT a plain enum passthrough: eufy has more modes than Homey's three, so the
  // remaining ones stay reachable through the generated `eufy_arming_armingmode` picker beside this.
  'arming.armingMode': {
    id: 'homealarm_state',
    writable: true,
    alsoCustom: true,
    read: (v) => ARMING_TO_HOMEY[String(v)],
    write: (v) => HOMEY_TO_ARMING[v],
  },

  // --- vacuum ------------------------------------------------------------
  // `returning` and `error` have no Homey equivalent and are deliberately left unmapped rather than
  // flattened; `alsoCustom` keeps the precise activity visible beside this.
  'vacuum_clean.activity': {
    id: 'vacuumcleaner_state',
    alsoCustom: true,
    read: (v) => VACUUM_ACTIVITY_TO_HOMEY[String(v)],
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

/**
 * eufy guard mode → Homey's three-value alarm state.
 *
 * `0` away, `1` home, `2` schedule, `3` custom, `63` disarmed, `47` geofence are the modes the
 * vendor's own app exposes. Only away/home/disarmed have a Homey equivalent; anything else leaves
 * `homealarm_state` untouched rather than being flattened into a wrong one, and is read through the
 * generated enum capability instead.
 */
const ARMING_TO_HOMEY: Readonly<Record<string, string>> = {
  0: 'armed',
  1: 'partially_armed',
  63: 'disarmed',
};

const HOMEY_TO_ARMING: Readonly<Record<string, number>> = {
  armed: 0,
  partially_armed: 1,
  disarmed: 63,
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
export function shapeOf(read: Pick<Read, 'type' | 'writable'>): Shape | null {
  const { type, writable } = read;
  // A writable boolean renders as a BUTTON, not a toggle. Both hold state — `volume_mute` is a
  // getable, setable boolean button in Homey's own capability set — but a wall of toggles reads as a
  // control panel, while buttons read as the settings-like switches these actually are.
  if (type === 'bool') return { type: 'boolean', uiComponent: writable ? 'button' : 'sensor', insights: true };
  if (type === 'enum') return { type: 'enum', uiComponent: 'picker', insights: false };
  if (type === 'number') return { type: 'number', uiComponent: writable ? 'slider' : 'sensor', insights: true };
  if (type === 'string') return { type: 'string', uiComponent: 'sensor', insights: false };
  return null; // unrenderable — omitted, with a log line at the call site
}

/** The generated capability id for a property with no standard equivalent. */
export function customIdFor(capability: string, property: string): string {
  return `${CUSTOM_PREFIX}${capability}_${property}`.toLowerCase().replace(/[^a-z0-9_]/g, '_');
}

/**
 * Resolve one `ReadDescriptor` to the Homey capability that should carry it.
 *
 * @param capability the SDK capability id (`battery`, `camera`, …)
 * @param read a `ReadDescriptor` from `describe().details[].reads[]`
 */
export function resolveRead(capability: string, read: Read): Omit<Binding, 'capability' | 'property'> | null {
  const key = `${capability}.${read.property}`;
  const std = STANDARD[key];
  if (std) {
    return {
      id: std.id,
      standard: true,
      // The SDK's `writable` is authoritative: it is read off the bound object, so it already means
      // "a caller can write this on THIS device". The table only says whether a write is *modelled*.
      writable: Boolean(std.writable && read.writable),
      read: std.read,
      write: std.write,
    };
  }
  const shape = shapeOf(read);
  if (!shape) return null;
  return {
    id: customIdFor(capability, read.property),
    standard: false,
    writable: read.writable,
    ...coercionFor(shape, read),
  };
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

  return {};
}

/**
 * Every Homey capability a device should carry, derived from its manifest.
 *
 * Sub-capabilities (`measure_battery.dock`) are not generated here: a duplicate standard id is
 * dropped, first-wins, because two SDK properties mapping to one Homey capability means the table
 * above is wrong, not that the device has two of that thing.
 *
 * @param manifest the result of `device.describe()`
 */
export function capabilitiesFor(manifest: Pick<DeviceManifest, 'details'> | { details?: readonly Detail[] }): {
  capabilities: string[];
  bindings: Map<string, Binding>;
  skipped: string[];
} {
  const capabilities: string[] = [];
  const bindings = new Map<string, Binding>();
  const skipped: string[] = [];

  for (const detail of (manifest.details ?? []) as readonly Detail[]) {
    for (const read of detail.reads ?? []) {
      const resolved = resolveRead(detail.capability, read);
      if (!resolved) {
        skipped.push(`${detail.capability}.${read.property}`);
        continue;
      }
      if (!bindings.has(resolved.id)) {
        bindings.set(resolved.id, { ...resolved, capability: detail.capability, property: read.property });
        capabilities.push(resolved.id);
      }

      // A property whose domain is wider than its Homey capability also gets the generated one, so
      // the states the standard capability cannot express stay visible.
      if (!STANDARD[`${detail.capability}.${read.property}`]?.alsoCustom) continue;
      const customId = customIdFor(detail.capability, read.property);
      if (bindings.has(customId) || !shapeOf(read)) continue;
      bindings.set(customId, {
        id: customId,
        standard: false,
        writable: read.writable,
        capability: detail.capability,
        property: read.property,
      });
      capabilities.push(customId);
    }
  }

  return { capabilities, bindings, skipped };
}
