/**
 * Which icon a paired device shows, chosen from what the SDK reports about THAT unit.
 *
 * Homey draws a device with its DRIVER's icon unless the pairing entry names one of its own, so
 * without this every device in a tile looks identical — a leak sensor, a smoke alarm and an entry
 * sensor all show the same generic sensor glyph, and a nine-tile app has nine icons for a house full
 * of hardware. A pairing entry may carry an `icon` path relative to `/drivers/<id>/assets/`, which is
 * the only place a per-device icon can be set.
 *
 * The variant is derived from capabilities, never from a model: a device released after this app
 * ships gets the right glyph because it reports `leak` or `ptz`, not because its model code is in a
 * table. That is the same rule `lib/routing.ts` follows one level up — the tile comes from the codec,
 * the glyph from the capabilities — and it is why there is no per-model asset list here.
 *
 * Only distinctions the SDK actually evidences get a variant. `TILE_CAPABILITIES` is the list of
 * capabilities a tile's devices can report, so a rule may only test one of its own tile's entries; a
 * tile whose devices differ in no observable way (locks, keypads, mowers, lights) has a single glyph
 * rather than a guess dressed up as a distinction.
 *
 * Homey resolves the icon at ADD time and does not re-read it, so a device that starts reporting a
 * new capability keeps the glyph it paired with. Re-pairing is the fix, and below 1.0 that is an
 * acceptable cost (see `AGENTS.md`).
 */

import type { Capability } from '@mega-yfue/eufy-sdk';
import { hasCapability, type CapabilityProbe, type Tile } from './routing.js';

/** A rule: the glyph to use when the unit answers `when`. First match wins, like the tile table. */
interface IconRule {
  variant: string;
  when: (dev: CapabilityProbe | undefined) => boolean;
}

/** `has('x') && has('y')`-style tests read better as a helper than as repeated calls. */
const has = (capability: Capability) => (dev: CapabilityProbe | undefined) => hasCapability(dev, capability);

/**
 * Ordered rules per tile. Order is the whole decision where a device satisfies two of them — a
 * pan-tilt camera with a spotlight is drawn as pan-tilt, because that is the shape of the thing.
 */
const RULES: Readonly<Record<Tile, readonly IconRule[]>> = {
  // `ptz` before `light`: the moving head is the silhouette, the lamp is a feature of it.
  camera: [
    { variant: 'pan-tilt', when: has('ptz') },
    { variant: 'spotlight', when: has('light') },
    { variant: 'battery', when: has('battery') },
  ],
  doorbell: [{ variant: 'battery', when: has('battery') }],
  // A Chime shares the station codec with a HomeBase but owns neither guard mode nor storage, which
  // is the only difference either reports. Stated as positive evidence of a chime rather than as the
  // fallback, so a HomeBase that fails to report `arming` on a slow pass is still drawn as a hub.
  station: [{ variant: 'chime', when: (dev) => !hasCapability(dev, 'arming') && !hasCapability(dev, 'storage') }],
  lock: [],
  keypad: [],
  // Alarms before the passive sensors: a unit reporting both smoke and CO is sold as a smoke alarm.
  sensor: [
    { variant: 'smoke', when: has('smoke') },
    { variant: 'co', when: has('co') },
    { variant: 'leak', when: has('leak') },
    { variant: 'contact', when: has('contact') },
    { variant: 'motion', when: has('motion') },
  ],
  vacuum: [{ variant: 'dock', when: has('vacuum_dock') }],
  mower: [],
  light: [],
};

/** The glyph for a device none of a tile's rules claim. Every tile has one, so the map is total. */
const FALLBACK: Readonly<Record<Tile, string>> = {
  camera: 'wired',
  doorbell: 'wired',
  station: 'hub',
  lock: 'lock',
  keypad: 'keypad',
  sensor: 'sensor',
  vacuum: 'robot',
  mower: 'mower',
  light: 'light',
};

/**
 * Every glyph this app must ship, per tile — the fallback included.
 *
 * Exported so a spec can assert each one exists on disk: a pairing entry naming a missing file is a
 * device with no icon at all, and nothing at build time would otherwise catch it.
 */
export const ICON_VARIANTS: Readonly<Record<Tile, readonly string[]>> = Object.fromEntries(
  (Object.keys(FALLBACK) as Tile[]).map((tile) => [
    tile,
    [...RULES[tile].map((rule) => rule.variant), FALLBACK[tile]],
  ]),
) as Record<Tile, readonly string[]>;

/**
 * The icon for a device being offered in a pairing list.
 *
 * @param tile the driver the device is being paired into
 * @param dev the SDK `Device`, or anything answering `has(capability)`
 * @returns a path relative to `/drivers/<tile>/assets/`, which is how Homey resolves a pair entry's icon
 */
export function iconFor(tile: Tile, dev: CapabilityProbe | undefined): string {
  const match = RULES[tile].find((rule) => rule.when(dev));
  return `/icons/${match?.variant ?? FALLBACK[tile]}.svg`;
}
