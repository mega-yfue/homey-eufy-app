/**
 * Draw the preview picture each dashboard widget is offered with.
 *
 * Committed as a generator rather than as binaries nobody can edit: a colour change is one line here
 * rather than four files, and `test/widgets.test.ts` fails when a widget in `widgets/` is missing from
 * `WIDGETS` below, so a new widget cannot ship wearing the last one's picture.
 *
 *   npx tsx tools/gen-widget-previews.ts
 *
 * This once drew the driver images too, from each driver's own glyph. Every driver now ships a product
 * photograph instead — `tools/artwork.ts` says which file each one comes from and `gen-photo-assets.ts`
 * cuts them — so that half drew nothing for any driver on disk and is gone. A driver added without a
 * photograph needs an image made for it; there is no glyph fallback waiting to catch it.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const BRAND = '#005d8e';

/** The widgets that get a drawn preview — every directory under `widgets/`. */
const WIDGETS = ['guard', 'vacuum'] as const;
type WidgetKind = (typeof WIDGETS)[number];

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

// 1024x1024, one per theme.
let count = 0;
for (const kind of WIDGETS) {
  await write(widgetPreview(kind, true), join(ROOT, 'widgets', kind, 'preview-dark.png'));
  await write(widgetPreview(kind, false), join(ROOT, 'widgets', kind, 'preview-light.png'));
  count += 2;
}

console.log(`rendered ${count} widget previews`);
