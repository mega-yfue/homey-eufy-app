import type { Capability, Codec } from '@mega-yfue/eufy-sdk';

/** The pairing tiles this app ships — one per driver folder. */
export type Tile =
  | 'doorbell'
  | 'camera'
  | 'station'
  | 'lock'
  | 'keypad'
  | 'sensor'
  | 'vacuum'
  | 'mower'
  | 'light'
  | 'display'
  | 'care';

/** What `tileFor` needs of a device manifest — a subset, so a test can pass a literal. */
export interface RoutableManifest {
  sn?: string;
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
 *   station | camera | sensor | lock | keypad | vacuum | mower | light | printer | display | tracker | care
 */

/** Codecs the SDK can report. Kept here so a test can prove the table covers all of them. */
export const CODECS = [
  'station', 'camera', 'sensor', 'lock', 'keypad', 'vacuum', 'mower', 'light', 'printer', 'display', 'tracker', 'care',
] as const satisfies readonly Codec[];

/**
 * Compile-time proof that {@link CODECS} names EVERY codec, not merely valid ones.
 *
 * `satisfies readonly Codec[]` only checks the entries it has, so the list silently went stale when
 * the SDK added `display`: a Smart Display resolved to a codec no rule and no `UNSUPPORTED` entry
 * mentioned, `tileFor` answered `null`, and the device was dropped from every pairing list with
 * nothing saying why — including the totality spec, which iterates this same list and so could not
 * see what was missing from it. This makes the omission a build error instead.
 *
 * A `never` assignment is used rather than a runtime list because the SDK publishes the union as a
 * TYPE and nothing at runtime enumerates it.
 */
type UncoveredCodec = Exclude<Codec, (typeof CODECS)[number]>;
const _everyCodecIsListed: UncoveredCodec extends never ? true : never = true;
void _everyCodecIsListed;

/** Tiles that are deliberately not offered, and why. */
export const UNSUPPORTED: Partial<Record<Codec, string>> = {
  // eufy's label printers have no sensible Homey device class and no demand. Named rather than
  // omitted so the codec → tile mapping stays total: every codec in, every one accounted for.
  printer: 'no suitable Homey device class',
  // A SmartTrack Link / Card reports nothing but its identity: the SDK gives the `tracker` codec an
  // empty capability baseline, so a tile would carry no reading and no control.
  tracker: 'reports nothing a Homey device could show or control',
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
  // The Smart Display, on its codec alone. Unlike `camera` this needs no capability test: `display` is
  // never the classifier's default for something it failed to recognise — it is reached only from the
  // T87Ax model prefix — so a device with this codec really is one.
  { tile: 'display', when: (m) => m.codec === 'display' },
  // The Smart Sock. Its Sock Base shares the codec and is turned away in `tileFor`.
  { tile: 'care', when: (m) => m.codec === 'care' },
];

/**
 * Capability test that tolerates a bare manifest (no live `Device` to ask).
 *
 * Exported because a pairing entry decides its tile from the same probe the tile table is read with,
 * and two spellings of "does this unit report x" would be two things to keep in step.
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
  // shortcut: a Wi-Fi Doorbell Chime 2 the SDK still resolves as a camera, which it is not; drop this
  // once every SDK this app builds against types it as a station (eufy-sdk#371).
  if (manifest.codec === 'camera' && manifest.sn?.startsWith('T8026')) return null;
  // The Sock Base only relays the sock's readings; the SDK reads nothing from the base itself.
  if (manifest.codec === 'care' && manifest.sn?.startsWith('T8351')) return null;
  for (const rule of RULES) if (rule.when(manifest, dev)) return rule.tile;
  return null;
}

/** Every tile the table can produce — the driver ids this app must ship. */
export const TILES: readonly Tile[] = RULES.map((r) => r.tile);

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
export const TILE_CAPABILITIES: Readonly<Record<Tile, readonly Capability[]>> = {
  camera: ['camera', 'video', 'snapshot', 'motion', 'person_detection', 'battery', 'light', 'ptz', 'siren', 'audio', 'rtsp', 'storage', 'arming', 'link', 'info'],
  doorbell: ['camera', 'video', 'snapshot', 'motion', 'person_detection', 'doorbell', 'battery', 'light', 'ptz', 'siren', 'audio', 'rtsp', 'storage', 'arming', 'link', 'info'],
  station: ['arming', 'storage', 'siren', 'battery', 'link', 'info'],
  lock: ['lock', 'doorbell', 'battery', 'link', 'info'],
  keypad: ['keypad', 'battery', 'link', 'info'],
  sensor: ['contact', 'leak', 'smoke', 'motion', 'siren', 'battery', 'link', 'info'],
  vacuum: ['vacuum_clean', 'vacuum_dock', 'suction', 'locate', 'battery', 'info'],
  mower: ['mower', 'battery', 'info'],
  light: ['smart_light', 'info'],
  // A screen, and what it will tell us about itself: its charge, and three identity strings. Narrow on
  // purpose — the display reports no screen, audio or assistant parameter on any capture, so nothing
  // here pretends to control it. `measure_battery` is the whole of what a person gets from the tile.
  display: ['display', 'info'],
  care: ['smart_sock', 'info'],
} as const;
