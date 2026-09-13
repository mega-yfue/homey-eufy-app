/**
 * Cut the App Store images and the photographed device images out of the source artwork.
 *
 *   npx tsx tools/gen-photo-assets.ts           write the files
 *   npx tsx tools/gen-photo-assets.ts --check   fail if they are out of date (CI)
 *
 * Beside `gen-assets.ts` rather than inside it, because the two draw from different places and
 * neither should be able to overwrite the other's output: this one reads the photography that
 * `tools/artwork.ts` describes, that one renders the driver glyphs, and it skips every driver named
 * there. So each file on disk has exactly one generator.
 *
 * The device renders arrive isolated on transparency, which is the whole reason they are used: a
 * product cut out of a scene carries that scene's ground and its shadows with it, and the two cannot
 * be separated by any threshold when the product is white and the ground is too. Compositing a
 * transparent render onto white asks nothing of the image at all.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { APP_IMAGE, BANNER, DEVICE_DIR, DEVICE_PHOTOS, SUBJECT_SCALE, type DevicePhoto } from './artwork.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const check = process.argv.includes('--check');

/** Homey's App Store sizes. Exact, not minimums — the CLI rejects anything else. */
const APP_SIZES = [
  ['small', 250, 175],
  ['large', 500, 350],
  ['xlarge', 1000, 700],
] as const;

/** Homey's device-image sizes: the picker list, and the device's own page. */
const DEVICE_SIZES = [
  ['small', 75],
  ['large', 500],
] as const;

/** Homey's App Store sizes are one frame; a device image is two, and they are not cropped alike. */
type DeviceSizeName = (typeof DEVICE_SIZES)[number][0];

/**
 * The render with its transparent margin removed, or unchanged where there is none to remove.
 *
 * libvips answers a zero-size box when a trim would take nothing — a render whose product already
 * touches all four edges — and the extract behind it then throws `bad extract area`. That is the
 * no-op case, not a failure, so it falls back to the image as it stands.
 */
async function trimmed(image: sharp.Sharp): Promise<Buffer> {
  const original = await image.png().toBuffer();
  try {
    return await sharp(original).trim().png().toBuffer();
  } catch {
    return original;
  }
}

/**
 * One product render, centred on white.
 *
 * `trim` after the optional width crop, not before: cutting a companion object away leaves the
 * product off-centre in a frame that was composed around both, and trimming to the remaining alpha is
 * what re-centres it. Trimming a render that was already isolated is a no-op beyond removing whatever
 * transparent margin it shipped with, which is what makes the subject scale mean the same thing for
 * every tile.
 *
 * `scale` is passed in rather than read here, because it differs per OUTPUT SIZE and not per product —
 * the device page crops what it is given and the list thumbnail does not. See {@link SUBJECT_SCALE}.
 */
async function devicePhoto(photo: DevicePhoto, size: number, scale: number): Promise<Buffer> {
  const source = sharp(join(ROOT, DEVICE_DIR, photo.file));
  // Re-encoded before the extract: libvips will not take a crop window straight off the WebP decoder.
  const image = photo.crop ? sharp(await source.png().toBuffer()).extract(photo.crop) : source;
  const subject = await sharp(await trimmed(image))
    .resize(Math.round(size * scale), Math.round(size * scale), { fit: 'inside' })
    .toBuffer();
  return sharp({ create: { width: size, height: size, channels: 3, background: '#ffffff' } })
    .composite([{ input: subject, gravity: 'centre' }])
    .png({ compressionLevel: 9 })
    .toBuffer();
}

/** The store image: the range as photographed, only reframed. Its ground is the art, not a defect. */
async function appPhoto(width: number, height: number): Promise<Buffer> {
  return sharp(join(ROOT, BANNER))
    .extract(APP_IMAGE)
    .resize(width, height)
    .png({ compressionLevel: 9 })
    .toBuffer();
}

/** Every file this tool owns, as a path and the bytes that belong at it. */
const wanted = new Map<string, Buffer>();
for (const [name, w, h] of APP_SIZES) {
  wanted.set(join(ROOT, 'assets', 'images', `${name}.png`), await appPhoto(w, h));
}
for (const [driver, photo] of Object.entries(DEVICE_PHOTOS)) {
  for (const [name, size] of DEVICE_SIZES) {
    wanted.set(
      join(ROOT, 'drivers', driver, 'assets', 'images', `${name}.png`),
      await devicePhoto(photo, size, SUBJECT_SCALE[name as DeviceSizeName]),
    );
  }
}

if (check) {
  const problems: string[] = [];
  for (const [path, bytes] of wanted) {
    if (!existsSync(path)) problems.push(`missing: ${relative(ROOT, path)}`);
    else if (!readFileSync(path).equals(bytes)) problems.push(`changed: ${relative(ROOT, path)}`);
  }
  if (problems.length) {
    console.error('Photo-derived images are out of date. Run `npm run gen:photo`.\n');
    for (const p of problems) console.error(`  ${p}`);
    process.exit(1);
  }
  console.log(`photo assets up to date (${wanted.size})`);
  process.exit(0);
}

for (const [path, bytes] of wanted) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
}
console.log(`cut ${wanted.size} images from the source artwork`);
