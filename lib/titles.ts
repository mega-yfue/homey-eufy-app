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
  // The scene PICKER — the gallery entry the run is actually playing, and the control that selects
  // the next one. Its property name says which of the two SDK ids it is; nobody using the tile needs
  // that. "Scene" rather than the SDK's "effect": it is what eufy's own app calls these, and the
  // internal vocabulary stays `effect` where it names the SDK's catalog.
  eufy_smart_light_lightcloudeffectid: 'Scene',
};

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
