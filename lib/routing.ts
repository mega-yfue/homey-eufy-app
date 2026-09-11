import type { Capability, Codec } from '@mega-yfue/eufy-sdk';

/** The category tiles — the nine kinds of thing this app knows how to present. */
export type Tile = 'doorbell' | 'camera' | 'station' | 'lock' | 'keypad' | 'sensor' | 'vacuum' | 'mower' | 'light';

/**
 * The driver that takes any eufy device, whatever its category.
 *
 * Homey's "Add device" screen is a list of DRIVERS and a pair session can only add devices to the
 * driver that started it, so nine category tiles mean nine trips through the account to add a
 * household. This tenth driver is the one trip: it accepts everything the nine do, and gives each
 * unit its real Homey class at runtime with `setClass()` rather than at build time.
 *
 * It is a driver id, deliberately NOT a {@link Tile}: nothing classifies INTO it. A device paired
 * here still has a category — {@link tileFor} answers it, and that is what picks the unit's
 * capabilities, its glyph and its Homey class.
 */
export const CATCH_ALL = 'device';

/** A driver this app ships: the nine category tiles, plus the catch-all. */
export type DriverTile = Tile | typeof CATCH_ALL;

/** What `tileFor` needs of a device manifest — a subset, so a test can pass a literal. */
export interface RoutableManifest {
  codec?: Codec | string;
  capabilities?: readonly Capability[] | readonly string[];
}

/** What `tileFor` needs of a bound device: the capability test, when one is available. */
export interface CapabilityProbe {
  has?(capability: Capability): boolean;
  capabilities?: readonly Capability[] | readonly string[];
}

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
export const CODECS = [
  'station', 'camera', 'sensor', 'lock', 'keypad', 'vacuum', 'mower', 'light', 'printer',
] as const satisfies readonly Codec[];

/** Tiles that are deliberately not offered, and why. */
export const UNSUPPORTED: Partial<Record<Codec, string>> = {
  // eufy's label printers have no sensible Homey device class and no demand. Named rather than
  // omitted so the codec → tile mapping stays total: nine codecs in, every one accounted for.
  printer: 'no suitable Homey device class',
};

/**
 * Ordered rules. First match wins, which is what makes doorbell-before-camera correct rather than
 * ambiguous — a doorbell IS a camera by codec, and only the order says which tile claims it.
 */
const RULES: readonly { tile: Tile; when: (m: RoutableManifest, dev: CapabilityProbe | undefined) => boolean }[] = [
  { tile: 'doorbell', when: (m, dev) => m.codec === 'camera' && hasCapability(dev, 'doorbell') },
  {
    tile: 'camera',
    // NOT `codec === 'camera'` alone. The SDK's classifier always returns a concrete codec and
    // defaults to `camera` when it recognises nothing, so an unknown device would land here and be
    // presented as a camera it is not. Requiring the capability keeps the default out.
    when: (m, dev) => m.codec === 'camera' && (hasCapability(dev, 'camera') || hasCapability(dev, 'video')),
  },
  { tile: 'station', when: (m) => m.codec === 'station' },
  { tile: 'lock', when: (m) => m.codec === 'lock' },
  { tile: 'keypad', when: (m) => m.codec === 'keypad' },
  { tile: 'sensor', when: (m) => m.codec === 'sensor' },
  { tile: 'vacuum', when: (m) => m.codec === 'vacuum' },
  { tile: 'mower', when: (m) => m.codec === 'mower' },
  { tile: 'light', when: (m) => m.codec === 'light' },
];

/**
 * Capability test that tolerates a bare manifest (no live `Device` to ask).
 *
 * Exported because `lib/device-icon.ts` asks the same question of the same shapes — a pairing entry
 * decides its tile and its glyph from one probe, and two spellings of "does this unit report x"
 * would be two things to keep in step.
 */
export function hasCapability(dev: CapabilityProbe | undefined, capability: Capability): boolean {
  if (dev && typeof dev.has === 'function') return dev.has(capability);
  return Array.isArray(dev?.capabilities) && (dev.capabilities as readonly string[]).includes(capability);
}

/**
 * The tile for a device, or `null` when none claims it.
 *
 * `null` is a real answer, not a failure: an unrecognised device that fell through to the `camera`
 * default without any camera capability genuinely has no home, and offering it under a tile would be
 * worse than leaving it out. The caller logs it.
 *
 * @param manifest the result of `device.describe()`
 * @param dev the SDK `Device`; falls back to `manifest.capabilities`
 */
export function tileFor(
  manifest: RoutableManifest | null | undefined,
  dev: CapabilityProbe | undefined = manifest ?? undefined,
): Tile | null {
  if (!manifest?.codec) return null;
  for (const rule of RULES) if (rule.when(manifest, dev)) return rule.tile;
  return null;
}

/** Every tile the table can produce. */
export const TILES: readonly Tile[] = RULES.map((r) => r.tile);

/** Every driver this app must ship — the nine category tiles, then the catch-all. */
export const DRIVER_TILES: readonly DriverTile[] = [...TILES, CATCH_ALL];

/**
 * The Homey device class each category takes.
 *
 * The nine category drivers declare their class in their own `driver.compose.json`, and a spec pins
 * this table to those files so the two cannot disagree. It exists as a table because the catch-all
 * has no build-time class to declare: its devices are every category at once, so each one is given
 * its class at runtime by `setClass()` — see {@link CATCH_ALL}.
 */
export const HOMEY_CLASS: Readonly<Record<Tile, string>> = {
  camera: 'camera',
  doorbell: 'doorbell',
  station: 'homealarm',
  lock: 'lock',
  keypad: 'remote',
  sensor: 'sensor',
  vacuum: 'vacuumcleaner',
  mower: 'lawnmower',
  light: 'light',
};

/**
 * Which SDK capabilities each tile's devices can plausibly have.
 *
 * Needed because Homey's Flow cards are STATIC per driver while capabilities are resolved per device:
 * a card has to be declared at build time for a device that may or may not turn out to have it. The
 * table is deliberately category-level — nine rows, the same granularity as the tiles themselves — and
 * never per model, which is the thing this app exists not to do.
 *
 * Over-inclusion is the safe direction: a trigger declared for a device that cannot fire it is a card
 * that never fires, whereas omitting one makes a real event unreachable from Flows. `codecBaseline()`
 * alone is too narrow — it gives a camera `video`/`motion` but not `battery`, `light` or `ptz`, which
 * every battery camera has.
 */
const CATEGORY_CAPABILITIES: Readonly<Record<Tile, readonly Capability[]>> = {
  camera: ['camera', 'video', 'snapshot', 'motion', 'person_detection', 'battery', 'light', 'ptz', 'siren', 'audio', 'rtsp', 'storage', 'info'],
  doorbell: ['camera', 'video', 'snapshot', 'motion', 'person_detection', 'doorbell', 'battery', 'light', 'ptz', 'siren', 'audio', 'rtsp', 'storage', 'info'],
  station: ['arming', 'storage', 'siren', 'battery', 'info'],
  lock: ['lock', 'battery', 'info'],
  keypad: ['keypad', 'battery', 'info'],
  sensor: ['contact', 'leak', 'smoke', 'co', 'motion', 'battery', 'info'],
  vacuum: ['vacuum_clean', 'vacuum_dock', 'suction', 'locate', 'battery', 'info'],
  mower: ['vacuum_clean', 'battery', 'info'],
  light: ['smart_light', 'info'],
} as const;

/**
 * The same table, plus the catch-all's row.
 *
 * The catch-all's devices are every category at once, so its row is the UNION of the nine — derived,
 * not written out, because a capability added to a category row has to reach it or a device paired
 * through the catch-all would be missing a Flow card the category tile offers.
 *
 * The static Flow surface this produces is over-inclusive by construction, and there is no narrower
 * honest answer: Homey declares a driver's cards at build time, and the catch-all's devices are not
 * known until pairing. What is NOT over-inclusive is the device itself — its capabilities are mapped
 * from its own category ({@link tileFor}), so a robot vacuum paired here is never given a camera's
 * controls, only offered a card that its own capability check refuses.
 */
export const TILE_CAPABILITIES: Readonly<Record<DriverTile, readonly Capability[]>> = {
  ...CATEGORY_CAPABILITIES,
  [CATCH_ALL]: [...new Set(TILES.flatMap((tile) => CATEGORY_CAPABILITIES[tile]))],
};
