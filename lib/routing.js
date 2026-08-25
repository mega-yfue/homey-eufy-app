/**
 * Which pairing tile a device belongs to — one ordered, total table.
 *
 * This is the app's single classification decision, and it lives in one place so it can be proved
 * total (every SDK codec resolves) and mutually exclusive (no device is offered under two tiles).
 * Nine predicates scattered across nine driver files could not be checked for either.
 *
 * The SDK's `Codec` union is closed:
 *   station | camera | sensor | lock | keypad | vacuum | mower | light | printer
 */

/** Codecs the SDK can report. Kept here so a test can prove the table covers all of them. */
export const CODECS = ['station', 'camera', 'sensor', 'lock', 'keypad', 'vacuum', 'mower', 'light', 'printer'];

/** Tiles that are deliberately not offered, and why. */
export const UNSUPPORTED = {
  // eufy's label printers have no sensible Homey device class and no demand. Named rather than
  // omitted so the codec → tile mapping stays total: nine codecs in, every one accounted for.
  printer: 'no suitable Homey device class',
};

/**
 * Ordered rules. First match wins, which is what makes doorbell-before-camera correct rather than
 * ambiguous — a doorbell IS a camera by codec, and only the order says which tile claims it.
 */
const RULES = [
  { tile: 'doorbell', when: (m, dev) => m.codec === 'camera' && has(dev, 'doorbell') },
  {
    tile: 'camera',
    // NOT `codec === 'camera'` alone. The SDK's classifier always returns a concrete codec and
    // defaults to `camera` when it recognises nothing, so an unknown device would land here and be
    // presented as a camera it is not. Requiring the capability keeps the default out.
    when: (m, dev) => m.codec === 'camera' && (has(dev, 'camera') || has(dev, 'video')),
  },
  { tile: 'station', when: (m) => m.codec === 'station' },
  { tile: 'lock', when: (m) => m.codec === 'lock' },
  { tile: 'keypad', when: (m) => m.codec === 'keypad' },
  { tile: 'sensor', when: (m) => m.codec === 'sensor' },
  { tile: 'vacuum', when: (m) => m.codec === 'vacuum' },
  { tile: 'mower', when: (m) => m.codec === 'mower' },
  { tile: 'light', when: (m) => m.codec === 'light' },
];

/** Capability test that tolerates a bare manifest (no live `Device` to ask). */
function has(dev, capability) {
  if (dev && typeof dev.has === 'function') return dev.has(capability);
  return Array.isArray(dev?.capabilities) && dev.capabilities.includes(capability);
}

/**
 * The tile for a device, or `null` when none claims it.
 *
 * `null` is a real answer, not a failure: an unrecognised device that fell through to the `camera`
 * default without any camera capability genuinely has no home, and offering it under a tile would be
 * worse than leaving it out. The caller logs it.
 *
 * @param {object} manifest the result of `device.describe()`
 * @param {object} [dev] the SDK `Device`; falls back to `manifest.capabilities`
 * @returns {string|null}
 */
export function tileFor(manifest, dev = manifest) {
  if (!manifest?.codec) return null;
  for (const rule of RULES) if (rule.when(manifest, dev)) return rule.tile;
  return null;
}

/** Every tile the table can produce — the driver ids this app must ship. */
export const TILES = RULES.map((r) => r.tile);
