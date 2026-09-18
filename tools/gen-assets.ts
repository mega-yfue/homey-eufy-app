/**
 * Render the driver imagery this app draws itself, and the widget previews.
 *
 * Committed as a generator rather than as binaries nobody can edit: the images are derived from the
 * same glyphs the driver icons use, so the device picker and the app icon cannot drift apart, and a
 * colour change is one line rather than twenty files.
 *
 *   npx tsx tools/gen-assets.ts
 *
 * **It no longer owns every image.** The App Store images and five drivers' device images are cut
 * from the product photograph in `assets/source/app-banner.png` by `gen-photo-assets.ts`; this draws
 * the rest. The split is `DEVICE_PHOTOS` in `tools/artwork.ts`, read by both, so no file on disk has
 * two generators racing to write it.
 *
 * What is drawn here is geometric: a device silhouette on the brand ground, no photography and no
 * eufy wordmark. That was once a rule for the whole app and is now a rule for this half of it — the
 * photograph is licensed artwork the maintainer holds the rights to, which a generated glyph does not
 * need to be.
 */

import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { isPhotographed } from './artwork.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const BRAND = '#005d8e';

/** The widgets that get a drawn preview — every directory under `widgets/`. */
const WIDGETS = ['guard', 'vacuum'] as const;
type WidgetKind = (typeof WIDGETS)[number];

/** Pull each driver's glyph out of its own icon, so there is one source for the shape. */
function glyphs(): Map<string, string> {
  const out = new Map<string, string>();
  for (const entry of readdirSync(join(ROOT, 'drivers'), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const svg = readFileSync(join(ROOT, 'drivers', entry.name, 'assets', 'icon.svg'), 'utf8');
    const inner = svg.replace(/^[\s\S]*?<svg[^>]*>/, '').replace(/<\/svg>[\s\S]*$/, '').trim();
    out.set(entry.name, inner);
  }
  return out;
}

/**
 * Place a 64-grid glyph at a given centre and size.
 *
 * `color`, not `fill`: the driver icons paint with `fill="currentColor"` so they adapt to wherever
 * they are used, and `currentColor` resolves against the CSS `color` property. Setting `fill` on the
 * group does nothing — the glyphs come out black, which reads as a bug.
 */
function place(glyph: string, cx: number, cy: number, size: number, color: string): string {
  const s = size / 64;
  return `<g transform="translate(${cx - size / 2} ${cy - size / 2}) scale(${s})" color="${color}">${glyph}</g>`;
}

/**
 * A driver image: its own glyph in brand colour, centred on white.
 *
 * White because the photographed drivers beside it are products on a white studio ground, and the
 * device picker shows all nine in one list. A brand-blue gradient tile next to a product shot does not
 * read as a different category, it reads as a missing image — so the ground is shared and the glyph
 * carries the difference. Which is also why the glyph is drawn at full strength rather than reversed
 * out of a wash: on white it is the only thing in the frame.
 */
function driverImage(size: number, glyph: string): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">
  <rect width="${size}" height="${size}" fill="#ffffff"/>
${place(glyph, size / 2, size / 2, size * 0.52, BRAND)}
</svg>`;
}

/**
 * A widget preview: simple shapes, no text, per Homey's guidance — it is meant to suggest the shape
 * of the widget in the picker, not to be a screenshot of it.
 */
function widgetPreview(kind: WidgetKind, dark: boolean): string {
  const size = 1024;
  const bg = dark ? '#15191d' : '#f3f5f7';
  const card = dark ? '#1f262d' : '#ffffff';
  const dim = dark ? '#33404b' : '#dfe5ea';

  // Each preview is its own widget's layout in blocks — a name row, then the row of choices — with the
  // one the widget would be showing as selected in brand colour. That is what distinguishes two
  // previews in the picker: they are different widgets, so they are different shapes.
  const bodies: Record<WidgetKind, string> = {
    guard: `<rect x="152" y="300" width="720" height="120" rx="24" fill="${dim}"/>
         <rect x="152" y="470" width="224" height="180" rx="28" fill="${dim}"/>
         <rect x="400" y="470" width="224" height="180" rx="28" fill="${dim}"/>
         <rect x="648" y="470" width="224" height="180" rx="28" fill="${BRAND}"/>`,
    // The robot's top row is split — a name beside its charge — then the activity it reported, then
    // the three verbs, with Clean lit: a widget worth a picture is one with a robot working.
    vacuum: `<rect x="152" y="280" width="432" height="72" rx="20" fill="${dim}"/>
         <rect x="760" y="280" width="112" height="72" rx="20" fill="${dim}"/>
         <rect x="152" y="392" width="600" height="104" rx="24" fill="${dim}"/>
         <rect x="152" y="548" width="224" height="180" rx="28" fill="${BRAND}"/>
         <rect x="400" y="548" width="224" height="180" rx="28" fill="${dim}"/>
         <rect x="648" y="548" width="224" height="180" rx="28" fill="${dim}"/>`,
  };
  const body = bodies[kind];

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">
  <rect width="${size}" height="${size}" fill="${bg}"/>
  <rect x="96" y="200" width="832" height="624" rx="56" fill="${card}"/>
  ${body}
</svg>`;
}

async function write(svg: string, path: string): Promise<void> {
  mkdirSync(dirname(path), { recursive: true });
  await sharp(Buffer.from(svg)).png({ compressionLevel: 9 }).toFile(path);
}

const g = glyphs();
let count = 0;
let skipped = 0;

// Driver images: 75x75 in the picker list, 500x500 on the detail page. A driver the photograph shows
// gets its own product instead — `gen-photo-assets.ts` writes those, and drawing a glyph over one
// here would make the last generator to run the winner.
for (const [id, glyph] of g) {
  if (isPhotographed(id)) {
    skipped += 1;
    continue;
  }
  for (const [name, size] of [
    ['small', 75],
    ['large', 500],
  ] as const) {
    await write(driverImage(size, glyph), join(ROOT, 'drivers', id, 'assets', 'images', `${name}.png`));
    count += 1;
  }
}

// Widget previews: 1024x1024, one per theme. `test/widgets.test.ts` fails when a widget in `widgets/`
// is missing from here, so a new widget cannot ship with the last one's picture.
for (const kind of WIDGETS) {
  await write(widgetPreview(kind, true), join(ROOT, 'widgets', kind, 'preview-dark.png'));
  await write(widgetPreview(kind, false), join(ROOT, 'widgets', kind, 'preview-light.png'));
  count += 2;
}

console.log(`rendered ${count} images from ${g.size - skipped} driver glyphs (${skipped} drivers are photographed)`);
