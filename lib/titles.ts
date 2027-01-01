/**
 * Human-readable titles derived from a property's own NAME.
 *
 * The SDK's `description` is never a title: those are protocol documentation carrying wire ids, model
 * codes and verification notes that must not reach a user-facing label. So a title is derived from the
 * property name here, with a small override table for the few names that read wrong on the tile they
 * appear on.
 *
 * Shared because two generators need the same title for one capability — the definition file
 * (`gen-capabilities`) and the Flow card that operates it (`gen-flow`). A card that said "Turn Light
 * on" while the tile button said "Spotlight" would be the same control under two names.
 */

/**
 * Titles the property's own name does not give, keyed by the generated capability id.
 *
 * Used sparingly: the derived name is right for almost everything. These are the cases where it is
 * ambiguous on the tile — a camera's spotlight controls sit next to the camera's own on/off, and
 * "brightness" means nothing without saying whose.
 */
export const CAPABILITY_TITLES: Readonly<Record<string, string>> = {
  eufy_light_light: 'Spotlight',
  eufy_light_brightness: 'Spotlight brightness',
  // The light-effect PICKER — the gallery entry the run is actually playing, and the control that
  // selects the next one. Its property name says which of the two SDK ids it is; nobody using the
  // tile needs that.
  eufy_smart_light_lightcloudeffectid: 'Light effect',
  eufy_smart_sock_lastlivesample: 'Last reading',
  // The legacy Tuya clean line names three robot readings differently from the newer line. Each takes
  // the newer line's title, so every RoboVac's tile reads the same rows whichever line it is on.
  eufy_vacuum_clean_workstatus: 'Activity',
  eufy_vacuum_clean_cleaningstrength: 'Suction',
  eufy_vacuum_clean_mopwater: 'Mop Level',
  eufy_vacuum_clean_loudness: 'Volume',
  eufy_treat_lasttossat: 'Last treat toss',
};

/**
 * What `measure_temperature` is called on a device. Only `battery.batteryTemperature` maps to it, and
 * Homey's own "Temperature" reads as the temperature around the camera.
 */
export const BATTERY_TEMPERATURE_TITLE = {
  en: 'Battery temperature',
  nl: 'Batterijtemperatuur',
  de: 'Batterietemperatur',
  fr: 'Température de la batterie',
  da: 'Batteritemperatur',
  es: 'Temperatura de la batería',
  it: 'Temperatura della batteria',
  no: 'Batteritemperatur',
  sv: 'Batteritemperatur',
  pl: 'Temperatura baterii',
  ru: 'Температура батареи',
  ko: '배터리 온도',
} as const;

/** What `alarm_problem` is called on a HomeBase, where it is about the recording drive alone. */
export const DRIVE_PROBLEM_TITLE = {
  en: 'Drive problem',
  nl: 'Probleem met de schijf',
  de: 'Problem mit dem Laufwerk',
  fr: 'Problème de disque',
  da: 'Problem med drevet',
  es: 'Problema con el disco',
  it: "Problema con l'unità",
  no: 'Problem med disken',
  sv: 'Problem med disken',
  pl: 'Problem z dyskiem',
  ru: 'Проблема с диском',
  ko: '드라이브 문제',
} as const;

/** What the guard modes are called: the SDK's own labels are bare identifiers (`away`, `custom1`). */
const GUARD_MODE_LABELS: Readonly<Record<string, string>> = {
  away: 'Away', home: 'Home', schedule: 'Schedule', custom1: 'Custom 1', custom2: 'Custom 2',
  custom3: 'Custom 3', off: 'Off', geo: 'Geo', disarmed: 'Disarmed',
};

/** The properties that hold a guard mode: the one set, and the one in effect under a schedule or geofence. */
const GUARD_MODE_PROPERTIES: ReadonlySet<string> = new Set(['armingMode', 'armingWorkingMode']);

/** The label for one value of an SDK enum: the guard modes' by hand, else the SDK's own. */
export function enumLabel(capability: string, property: string, label: string): string {
  return (capability === 'arming' && GUARD_MODE_PROPERTIES.has(property) && GUARD_MODE_LABELS[label]) || label;
}

/** `nightVision` → `Night Vision`; `rssi` → `RSSI`. */
export function titleOf(name: string): string {
  const initialisms: Record<string, string> = {
    rssi: 'RSSI', ai: 'AI', led: 'LED', sd: 'SD', wdr: 'WDR', iq: 'IQ', pir: 'PIR',
    wifi: 'WiFi', ssid: 'SSID', ip: 'IP', mac: 'MAC',
  };
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[\s_]+/)
    .map((w) => initialisms[w.toLowerCase()] ?? w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

/** The title for a generated capability: its override, or the name derived from the property. */
export function titleForCapability(id: string, property: string): string {
  return CAPABILITY_TITLES[id] ?? titleOf(property);
}
