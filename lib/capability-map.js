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

/** Custom capability ids are prefixed so they can never collide with a Homey system capability. */
export const CUSTOM_PREFIX = 'eufy_';

/**
 * Rule 1 — the standard-capability table.
 *
 * `read` converts an SDK value to Homey's representation; `write` converts back. A pair is only
 * declared where the two representations genuinely differ, so most entries are a bare id.
 */
export const STANDARD = {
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
    read: (v) => ARMING_TO_HOMEY[String(v)],
    write: (v) => HOMEY_TO_ARMING[v],
  },

  // --- vacuum ------------------------------------------------------------
  'vacuum_clean.waterTank': { id: 'alarm_tank_empty', read: (v) => !v },
  'vacuum_clean.mopPad': { id: 'alarm_cleaning_pad_missing', read: (v) => !v },
};

/**
 * eufy guard mode → Homey's three-value alarm state.
 *
 * `0` away, `1` home, `2` schedule, `3` custom, `63` disarmed, `47` geofence are the modes the
 * vendor's own app exposes. Only away/home/disarmed have a Homey equivalent; anything else leaves
 * `homealarm_state` untouched rather than being flattened into a wrong one, and is read through the
 * generated enum capability instead.
 */
const ARMING_TO_HOMEY = {
  0: 'armed',
  1: 'partially_armed',
  63: 'disarmed',
};

const HOMEY_TO_ARMING = {
  armed: 0,
  partially_armed: 1,
  disarmed: 63,
};

function clamp01(n) {
  return Math.min(1, Math.max(0, Number(n)));
}

/**
 * Rule 2 — how a property with no standard equivalent is rendered.
 *
 * Mirrors the rule `ha-eufy-sdk-bridge` documents for Home Assistant entities (writable bool →
 * switch, enum → select, number → number, else sensor), so the two hosts present the same device the
 * same way. A divergence between them should be a deliberate note, not an accident.
 *
 * @returns {{ type: string, uiComponent: string|null, insights: boolean }}
 */
export function shapeOf(read) {
  const { type, writable } = read;
  if (type === 'bool') return { type: 'boolean', uiComponent: writable ? 'toggle' : 'sensor', insights: true };
  if (type === 'enum') return { type: 'enum', uiComponent: 'picker', insights: false };
  if (type === 'number') return { type: 'number', uiComponent: writable ? 'slider' : 'sensor', insights: true };
  if (type === 'string') return { type: 'string', uiComponent: 'sensor', insights: false };
  return null; // unrenderable — omitted, with a log line at the call site
}

/** The generated capability id for a property with no standard equivalent. */
export function customIdFor(capability, property) {
  return `${CUSTOM_PREFIX}${capability}_${property}`.toLowerCase().replace(/[^a-z0-9_]/g, '_');
}

/**
 * Resolve one `ReadDescriptor` to the Homey capability that should carry it.
 *
 * @param {string} capability the SDK capability id (`battery`, `camera`, …)
 * @param {object} read a `ReadDescriptor` from `describe().details[].reads[]`
 * @returns {{ id: string, standard: boolean, writable: boolean, read?: Function, write?: Function }|null}
 */
export function resolveRead(capability, read) {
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
  if (!shapeOf(read)) return null;
  return { id: customIdFor(capability, read.property), standard: false, writable: read.writable };
}

/**
 * Every Homey capability a device should carry, derived from its manifest.
 *
 * Sub-capabilities (`measure_battery.dock`) are not generated here: a duplicate standard id is
 * dropped, first-wins, because two SDK properties mapping to one Homey capability means the table
 * above is wrong, not that the device has two of that thing.
 *
 * @param {object} manifest the result of `device.describe()`
 * @returns {{ capabilities: string[], bindings: Map<string, object>, skipped: string[] }}
 */
export function capabilitiesFor(manifest) {
  const capabilities = [];
  const bindings = new Map();
  const skipped = [];

  for (const detail of manifest.details ?? []) {
    for (const read of detail.reads ?? []) {
      const resolved = resolveRead(detail.capability, read);
      if (!resolved) {
        skipped.push(`${detail.capability}.${read.property}`);
        continue;
      }
      if (bindings.has(resolved.id)) continue;
      bindings.set(resolved.id, { ...resolved, capability: detail.capability, property: read.property });
      capabilities.push(resolved.id);
    }
  }

  return { capabilities, bindings, skipped };
}
