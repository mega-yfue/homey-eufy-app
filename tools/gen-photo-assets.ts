/**
 * Cut the App Store images and the photographed device images out of the product render.
 *
 *   npx tsx tools/gen-photo-assets.ts           write the files
 *   npx tsx tools/gen-photo-assets.ts --check   fail if they are out of date (CI)
 *
 * Beside `gen-assets.ts` rather than inside it, because the two draw from different sources and
 * neither should be able to overwrite the other's output: this one reads one photograph and
 * `tools/banner.ts` says which rectangles of it belong where, while that one renders the driver
 * glyphs. It skips every driver named there, so each file on disk has exactly one generator.
 *
 * **The white ground is measured, not assumed.** A crop keeps a margin of studio background, the
 * median of that border ring is taken as what the ground IS, and a per-channel gain maps it to
 * {@link GROUND_TARGET}. Per channel because the ground is faintly blue and a single gain would keep
 * the cast; measured per crop because the render's ground is a gradient, flat across one product but
 * not across the frame. Cutting the background out instead was tried and does not work here: a
 * region-grow from the border follows that same gradient straight into the white products — the
 * HomeBase, the floodlight's lamps and the sensors are only a few levels above the ground they stand
 * on — and takes their bodies with it.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { APP_IMAGE, DEVICE_PHOTOS, GROUND_TARGET, MARGIN, SOURCE, SUBJECT_SCALE, type Box } from './banner.js';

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

/**
 * The crop's own ground, as the median of its border ring.
 *
 * A median rather than a mean: a box can clip the corner of a neighbouring product or a ring edge,
 * and one dark intruder moves a mean enough to tint the whole result. Half the border would have to
 * be wrong before a median follows it.
 */
async function groundColour(crop: Buffer): Promise<[number, number, number]> {
  const { data, info } = await sharp(crop).raw().toBuffer({ resolveWithObject: true });
  const { width, height, channels } = info;
  const samples: number[][] = [[], [], []];
  const take = (i: number) => {
    for (let c = 0; c < 3; c++) samples[c]!.push(data[i * channels + c]!);
  };
  for (let x = 0; x < width; x++) {
    take(x);
    take((height - 1) * width + x);
  }
  for (let y = 0; y < height; y++) {
    take(y * width);
    take(y * width + width - 1);
  }
  return samples.map((v) => v.sort((a, b) => a - b)[v.length >> 1]!) as [number, number, number];
}

/** One product, lifted onto white and centred in a square. */
async function devicePhoto(box: Box, size: number): Promise<Buffer> {
  const crop = await sharp(join(ROOT, SOURCE))
    .extract({
      left: box.left - MARGIN,
      top: box.top - MARGIN,
      width: box.width + MARGIN * 2,
      height: box.height + MARGIN * 2,
    })
    .toBuffer();
  const gain = (await groundColour(crop)).map((v) => GROUND_TARGET / v);
  const subject = await sharp(crop)
    .linear(gain, [0, 0, 0])
    .resize(Math.round(size * SUBJECT_SCALE), Math.round(size * SUBJECT_SCALE), { fit: 'inside' })
    .toBuffer();
  return sharp({ create: { width: size, height: size, channels: 3, background: '#ffffff' } })
    .composite([{ input: subject, gravity: 'centre' }])
    .png({ compressionLevel: 9 })
    .toBuffer();
}

/** The store image: the cluster as photographed, only reframed. Its ground is the art, not a defect. */
async function appPhoto(width: number, height: number): Promise<Buffer> {
  return sharp(join(ROOT, SOURCE))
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
for (const [driver, box] of Object.entries(DEVICE_PHOTOS)) {
  for (const [name, size] of DEVICE_SIZES) {
    wanted.set(join(ROOT, 'drivers', driver, 'assets', 'images', `${name}.png`), await devicePhoto(box, size));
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
console.log(`cut ${wanted.size} images from ${SOURCE}`);
