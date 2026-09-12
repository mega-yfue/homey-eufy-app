/**
 * Bundled artwork, put where Homey can use it as a device icon.
 *
 * Homey resolves a pairing entry's `icon` relative to `/drivers/<driver_id>/assets/`, and
 * **`/userdata` is the one documented exception** — it exists so an app can place an icon at runtime
 * and reference it while pairing (Homey ≥ 12.3.0; this app's floor is 12.9.0). That exception is what
 * makes one app-level `assets/icons/` tree reachable from every driver. The alternative was
 * copying 65 files into ten driver folders at build time, because the bundle is read-only and a
 * driver cannot reach outside its own assets folder.
 *
 * `/userdata` is already this app's scratch space — `lib/ffmpeg.ts` caches a binary there — so the
 * directory is known writable on a Homey Pro. Every path here answers `null` rather than throwing
 * when it is not: a host that will not take the copy falls back to the tile's own glyph
 * (`lib/device-icon.ts`), which is a device drawn generically, not a pairing that fails.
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
 */

import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The bundled artwork, resolved from this module rather than from the working directory.
 *
 * The app runs out of `.homeybuild/`, where the compiled `lib/` sits beside a copy of `assets/`, so
 * one relative step up lands on the icons either way — from the build output and from the source tree
 * a test runs against.
 */
const BUNDLED = fileURLToPath(new URL('../assets/icons/', import.meta.url));

/** The nine category tiles' glyph sets, resolved the same way and for the same reason. */
const GLYPHS = fileURLToPath(new URL('../drivers/', import.meta.url));

/** Where a staged copy goes. The only directory an app may write. */
export const STAGED_DIR = '/userdata/icons';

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
 * always leaves a long tail. Requiring one keeps `T8B0` from claiming a model code that merely starts
 * the same way, while still resolving a serial to the product it names.
 */
const SERIAL_TAIL = 6;

/** A serial carries no punctuation, which is what separates it from a model code like `T8142-Z`. */
const SERIAL = /^[A-Z0-9]+$/;

/**
 * The file that draws an identifier, which may be a model code or a serial beginning with one.
 *
 * Exact match first, so a model code always resolves to its own artwork and never to a shorter code's.
 * Only then the longest artwork key the identifier starts with — longest, because `T8L00` and a
 * hypothetical `T8L0` must not race, and the more specific answer is the right one.
 */
function artworkFor(identifier: string): string | undefined {
  const exact = ARTWORK.get(identifier);
  if (exact) return exact;
  if (!SERIAL.test(identifier)) return undefined;

  let best: string | undefined;
  for (const key of ARTWORK.keys()) {
    if (!identifier.startsWith(key)) continue;
    if (identifier.length - key.length < SERIAL_TAIL) continue;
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
 * Put a model's artwork where Homey can read it, and answer the path a pairing entry should carry.
 *
 * Copied on first use rather than at startup, so an install only stages the models it actually owns.
 *
 * @param model `describe().model` — a T-code, or a serial that starts with one
 * @param into the staging directory; overridable so a spec need not write to `/userdata`
 * @returns the icon path, or `null` when there is no artwork for the model or the copy failed
 */
export function stageModelIcon(model: string | null | undefined, into: string = STAGED_DIR): string | null {
  const file = artworkFor((model ?? '').trim().toUpperCase());
  if (!file) return null;
  // Named for the FILE, not for what was asked about: every unit of a model shares one drawing, so
  // staging per serial would copy the same bytes once per device.
  return stage(join(BUNDLED, file), join(into, file), into);
}

/**
 * Put a CATEGORY tile's glyph where a driver that does not own it can read it.
 *
 * The catch-all driver pairs every kind of device, and a device's glyph belongs to its category —
 * a leak sensor's drop, a robot's dock — but the files live in the nine category drivers' own asset
 * folders, which the catch-all cannot reach. Rather than shipping a tenth copy of all twenty (and a
 * generator plus a CI check to keep it honest), the same `/userdata` exception that carries the model
 * artwork carries the glyph.
 *
 * The staged name carries the tile because the variant names collide across tiles on purpose:
 * `camera/battery.svg` and `doorbell/battery.svg` are different drawings of different products.
 *
 * @param tile the device's category, from `tileFor()`
 * @param variant the glyph name, from `variantFor()`
 * @param into the staging directory; overridable so a spec need not write to `/userdata`
 * @returns the icon path, or `null` when the file is missing or the copy failed
 */
export function stageTileGlyph(tile: string, variant: string, into: string = STAGED_DIR): string | null {
  return stage(join(GLYPHS, tile, 'assets', 'icons', `${variant}.svg`), join(into, `${tile}-${variant}.svg`), into);
}

/**
 * Copy a bundled SVG to the staging directory, once.
 *
 * Re-copied when the bundled file's size no longer matches the staged one, which is how new artwork
 * from an app update reaches devices paired after it — Homey reads a device's icon once, when the
 * device is added, so a copy already in place is only ever read by a FUTURE pairing.
 */
function stage(source: string, target: string, into: string): string | null {
  try {
    if (!existsSync(source)) return null;
    if (!existsSync(target) || statSync(target).size !== statSync(source).size) {
      mkdirSync(into, { recursive: true });
      copyFileSync(source, target);
    }
  } catch {
    return null;
  }
  return target;
}
