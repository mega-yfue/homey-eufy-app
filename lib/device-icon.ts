/**
 * The glyph a device is drawn with when there is no artwork of the model itself.
 *
 * The second of the three tiers a pairing entry's `icon` is answered from: `lib/model-icon.ts` draws
 * the product where this app has a picture of it, this draws a unit whose capabilities say it is a
 * RECOGNISABLY different shape from its tile's, and everything else falls through to the driver's
 * own `icon.svg` — which is what Homey uses when a pairing entry carries no `icon` at all. Without
 * the middle tier every device in a tile looks identical: a leak sensor, a smoke alarm and an entry
 * sensor all showing the same generic sensor glyph.
 *
 * The third tier is Homey's, not this module's, and that is the point of {@link iconFor} answering
 * `null`. Every glyph a tile used to carry for "none of the above" was a byte-identical copy of that
 * driver's own `icon.svg` — nine files restating what the driver already says — and the one that was
 * not (the sensor tile's) was a second generic sensor drawn slightly differently from the tile it sat
 * in. Naming no icon is both fewer files and the more honest answer: a device this app can say
 * nothing specific about is drawn as what its tile is.
 *
 * The variant is derived from capabilities, never from a model, and that is the point of the tier:
 * model artwork can only draw a model someone has already drawn, while a device released after this
 * app ships still gets the right glyph because it reports `leak` or `ptz`. It is the same rule
 * `lib/routing.ts` follows one level up — the tile comes from the codec, the glyph from the
 * capabilities.
 *
 * Only distinctions the SDK actually evidences get a variant. `TILE_CAPABILITIES` is the list of
 * capabilities a tile's devices can report, so a rule may only test one of its own tile's entries; a
 * tile whose devices differ in no observable way (locks, keypads, mowers, lights) has NO rules at all
 * and every one of its devices is drawn with the driver icon, rather than a guess dressed up as a
 * distinction.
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

/**
 * Every glyph a tile must ship, in rule order.
 *
 * Derived from the rule table rather than listed as a second one, which could disagree with it.
 * Exported so a spec can assert each one exists on disk: a pairing entry naming a missing file is a
 * device with no icon at all, and nothing at build time would otherwise catch it. A tile with no
 * rules ships no glyphs — its devices are all drawn with the driver icon.
 */
export function variantsFor(tile: Tile): readonly string[] {
  return RULES[tile].map((rule) => rule.variant);
}

/**
 * The icon for a device being offered in a pairing list, or `null` for the driver's own.
 *
 * `null` is the answer for every device none of its tile's rules claim, and it is not a failure: a
 * pairing entry that names no icon is drawn by Homey with `drivers/<tile>/assets/icon.svg`, which is
 * the right picture for a device this app can say nothing more specific about. The caller omits the
 * field rather than substituting a path.
 *
 * @param tile the driver the device is being paired into
 * @param dev the SDK `Device`, or anything answering `has(capability)`
 * @returns a path relative to `/drivers/<tile>/assets/` — how Homey resolves a pair entry's icon — or
 *   `null` to leave the entry without one
 */
export function iconFor(tile: Tile, dev: CapabilityProbe | undefined): string | null {
  const match = RULES[tile].find((rule) => rule.when(dev));
  return match ? `/icons/${match.variant}.svg` : null;
}
