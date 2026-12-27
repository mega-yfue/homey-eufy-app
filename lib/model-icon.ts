/**
 * The per-model artwork in `assets/icons/`, put where Homey can use it as a device icon.
 *
 * Homey resolves a pairing entry's `icon` relative to `/drivers/<driver_id>/assets/`, and a driver
 * cannot reach outside that folder. So `tools/gen-model-icons.ts` copies each drawing into
 * `assets/models/` of every driver a device of that model can be paired under (see
 * {@link modelIconTiles}), and {@link modelIconPath} answers the path a pairing entry carries. The
 * copies are part of the read-only bundle, so this works on every platform the app runs on — Homey
 * Cloud included, which has no `/userdata` to stage a file into at runtime.
 *
 * A model this app has no drawing of leaves the pairing entry with no icon at all, which draws the
 * device with its DRIVER's own `icon.svg` — generic, but honest.
 *
 * The artwork is line art at arbitrary viewBoxes rather than glyphs on the 64 grid, because Homey
 * renders a device icon as a single-colour mask: what survives is the outline. One measured
 * exception — `T8030` is drawn as filled panels and flattens to a solid silhouette.
 *
 * **The identifier this is asked about is not always a model code.** `DeviceManifest.model` is
 * documented as the T-code, but the SDK assigns the cloud's `device_model` field verbatim, and for
 * some units that field carries the whole 16-character serial (`T8113` followed by the unit's own
 * suffix). So the lookup resolves a serial to the model it starts with — see {@link artworkFor}.
 *
 * That is compensating for a defect rather than owning a device fact, and it is deliberately the only
 * thing here that does so. The defect is the SDK's and is still open: the same passthrough means the
 * unit misses its `MODEL_REGISTRY` row, falls through `codecFromModel` to the classifier's default,
 * and shows its serial as its `modelName`. None of those can be fixed from this repo, and this
 * function must go when the SDK stops handing out serials.
 *
 * A hardware variant is drawn as its base model. The vendor reports a variant of a product as its own
 * code, the base code plus a letter or two (`T8210C` of `T8210`, `T8410C` of `T8410`), and the drawing
 * of the base model is the drawing of the variant — see {@link VARIANT_SUFFIX}.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { codecFromModel } from '@mega-yfue/eufy-sdk';
import { TILE_CAPABILITIES, TILES, tileFor, type Tile } from './routing.js';

/**
 * The bundled artwork, resolved from this module rather than from the working directory.
 *
 * The app runs out of `.homeybuild/`, where the compiled `lib/` sits beside a copy of `assets/`, so
 * one relative step up lands on the icons either way — from the build output and from the source tree
 * a test runs against.
 */
const BUNDLED = fileURLToPath(new URL('../assets/icons/', import.meta.url));

/** The bundled driver folders, resolved the same way as {@link BUNDLED}. */
const DRIVERS = fileURLToPath(new URL('../drivers/', import.meta.url));

/** The folder under each driver's `assets/` that holds its copies of the artwork. */
export const MODELS_DIR = 'models';

/**
 * Model key (uppercase) → the file that draws it.
 *
 * Read once: the tree is fixed for the life of an install, and 65 short strings cost nothing against
 * a budget measured in megabytes. A missing or unreadable folder is an empty map, not a throw.
 */
const ARTWORK: ReadonlyMap<string, string> = (() => {
  const out = new Map<string, string>();
  try {
    for (const file of readdirSync(BUNDLED)) {
      if (file.endsWith('.svg')) out.set(file.slice(0, -4).toUpperCase(), file);
    }
  } catch {
    // No artwork tree — every device falls back to its tile's glyph.
  }
  return out;
})();

/**
 * How much of an identifier past the model code makes it a serial rather than a longer model code.
 *
 * A eufy serial is sixteen characters, of which the model code is four or five, so a real serial
 * always leaves a long tail. Requiring one keeps `T8113` from claiming a model code that merely starts
 * the same way, while still resolving a serial to the product it names.
 */
const SERIAL_TAIL = 6;

/** A serial carries no punctuation, which is what separates it from a model code like `T8142-Z`. */
const SERIAL = /^[A-Z0-9]+$/;

/**
 * The tail that makes a code a hardware variant of a drawn model: one or two letters, as in `T8410C`
 * or `T8L02X`. Letters only, because a digit continues the model number itself — `T81131` is a
 * different code from `T8113`, not a variant of it.
 */
const VARIANT_SUFFIX = /^[A-Z]{1,2}$/;

/**
 * The file that draws an identifier, which may be a model code, a hardware variant of one, or a serial
 * beginning with one.
 *
 * Exact match first, so a model code always resolves to its own artwork and never to a shorter code's.
 * Only then the longest artwork key the identifier starts with, where the rest is a serial's tail or a
 * {@link VARIANT_SUFFIX} — longest, because `T8L00` and a hypothetical `T8L0` must not race, and the
 * more specific answer is the right one.
 */
function artworkFor(identifier: string): string | undefined {
  const exact = ARTWORK.get(identifier);
  if (exact) return exact;
  if (!SERIAL.test(identifier)) return undefined;

  let best: string | undefined;
  for (const key of ARTWORK.keys()) {
    if (!identifier.startsWith(key)) continue;
    const tail = identifier.slice(key.length);
    if (tail.length < SERIAL_TAIL && !VARIANT_SUFFIX.test(tail)) continue;
    if (!best || key.length > best.length) best = key;
  }
  return best === undefined ? undefined : ARTWORK.get(best);
}

/** Whether this app ships artwork for a model. `null`, blank and unknown models all answer `false`. */
export function hasModelIcon(model: string | null | undefined): boolean {
  return artworkFor((model ?? '').trim().toUpperCase()) !== undefined;
}

/** Every model this app draws individually — exported so a spec can check the tree against itself. */
export function modelsWithIcons(): readonly string[] {
  return [...ARTWORK.keys()].sort();
}

/**
 * The pairing-entry `icon` for a model on a tile, or `null` where that tile's driver ships no drawing.
 *
 * The path is relative to `/drivers/<tile>/assets/`, which is how Homey resolves an entry's `icon`,
 * and it points at the copy `tools/gen-model-icons.ts` places in `assets/models/`. Answered only when
 * that copy is actually in the bundle: a path to a missing file would be a device drawn with no icon
 * at all, while `null` leaves the field out and Homey draws the driver's own `icon.svg`.
 *
 * @param model `describe().model` — a T-code, or a serial that starts with one
 * @param tile the driver id the entry is offered under
 * @param drivers the bundled `drivers/` tree; overridable so a spec can point at a fixture
 */
export function modelIconPath(
  model: string | null | undefined,
  tile: string,
  drivers: string = DRIVERS,
): string | null {
  const file = artworkFor((model ?? '').trim().toUpperCase());
  if (!file || !existsSync(join(drivers, tile, 'assets', MODELS_DIR, file))) return null;
  return `/${MODELS_DIR}/${file}`;
}

/**
 * The tiles a drawing is copied to: every tile a device of that model can be routed to.
 *
 * Read off the routing table itself rather than a second mapping — a tile receives a model when
 * {@link tileFor} would place a device with that model's codec and that tile's capabilities on it — so
 * a camera code reaches both the camera and the doorbell tile, and nothing else. A code the SDK infers
 * no codec from reaches every tile: the drawing costs a few kilobytes per copy, and leaving it out
 * would draw a device the app has artwork for with its driver's generic icon.
 */
export function modelIconTiles(key: string): Tile[] {
  const codec = codecFromModel(key);
  if (codec === undefined) return [...TILES];
  return TILES.filter((tile) => tileFor({ codec }, { capabilities: TILE_CAPABILITIES[tile] }) === tile);
}

/**
 * The key of the drawing for a model — the model code its file is named for — or `undefined` where
 * this app has none. A serial resolves to the model it starts with, as {@link modelIconPath} does.
 */
export function modelIconKey(model: string | null | undefined): string | undefined {
  const file = artworkFor((model ?? '').trim().toUpperCase());
  return file?.slice(0, -4).toUpperCase();
}

/**
 * The bundled drawing for a {@link modelIconKey}, as SVG text, or `undefined` for a key it does not
 * name. Read from the bundle on each call: only a key the artwork table holds reaches the filesystem,
 * so nothing a caller passes can name another file.
 */
export function modelIconSvg(key: string): string | undefined {
  const file = ARTWORK.get(key.toUpperCase());
  if (!file) return undefined;
  try {
    return readFileSync(join(BUNDLED, file), 'utf8');
  } catch {
    return undefined;
  }
}
