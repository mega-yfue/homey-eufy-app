/**
 * The per-model artwork in `assets/icons/`, put where Homey can use it as a device icon.
 *
 * Homey resolves a pairing entry's `icon` relative to `/drivers/<driver_id>/assets/`, and
 * **`/userdata` is the one documented exception** — it exists so an app can place an icon at runtime
 * and reference it while pairing (Homey ≥ 12.3.0; this app's floor is 12.9.0). That exception is what
 * makes one app-level `assets/icons/` tree reachable from all nine drivers. The alternative was
 * copying 65 files into nine driver folders at build time, because the bundle is read-only and a
 * driver cannot reach outside its own assets folder.
 *
 * `/userdata` is already this app's scratch space — `lib/ffmpeg.ts` caches a binary there — so the
 * directory is known writable on a Homey Pro. Every path here answers `null` rather than throwing
 * when it is not: a host that will not take the copy leaves the pairing entry with no icon at all,
 * which draws the device with its DRIVER's own `icon.svg` — generic, but honest, and not a pairing
 * that fails. That is also the answer for any model this app has no drawing of.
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

import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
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
 * Re-copied when the bundled bytes no longer match the staged ones, which is how new artwork from an
 * app update reaches the staged copy — see {@link refreshStagedIcons} for the copies already in place.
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
  const source = join(BUNDLED, file);
  const target = join(into, file);
  try {
    if (!existsSync(target) || !readFileSync(target).equals(readFileSync(source))) {
      mkdirSync(into, { recursive: true });
      copyFileSync(source, target);
    }
  } catch {
    return null;
  }
  return target;
}

/**
 * Re-stage every drawing already in the staging directory from the bundled artwork.
 *
 * A staged file is only written while pairing, so after an app update the copies that existing
 * devices were paired with still hold the previous drawing. This brings each one in line with the
 * bundle; files with no bundled counterpart are left alone. Whether Homey re-reads a paired device's
 * icon from this path rather than from a copy of its own taken at add time is the host's behaviour,
 * not this module's.
 *
 * @param into the staging directory; overridable so a spec need not write to `/userdata`
 * @returns the paths that were re-copied; empty when nothing changed or the directory is unreadable
 */
export function refreshStagedIcons(into: string = STAGED_DIR): string[] {
  let staged: string[];
  try {
    staged = readdirSync(into);
  } catch {
    return [];
  }
  const refreshed: string[] = [];
  for (const file of staged) {
    if (!file.endsWith('.svg') || ARTWORK.get(file.slice(0, -4).toUpperCase()) !== file) continue;
    const target = join(into, file);
    try {
      if (readFileSync(target).equals(readFileSync(join(BUNDLED, file)))) continue;
      copyFileSync(join(BUNDLED, file), target);
      refreshed.push(target);
    } catch {
      continue;
    }
  }
  return refreshed;
}

/**
 * The key of the drawing for a model — the model code its file is named for — or `undefined` where
 * this app has none. A serial resolves to the model it starts with, as {@link stageModelIcon} does.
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
