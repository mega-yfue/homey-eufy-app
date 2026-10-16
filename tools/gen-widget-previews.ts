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
const WIDGETS = ['guard', 'vacuum', 'lock', 'overview', 'activity', 'snapshot', 'quickresponse', 'scenes', 'incidents', 'lights', 'battery', 'cameras', 'sensors', 'mower', 'vacuummap', 'vacuumsettings'] as const;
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

  // Each preview is its own widget's layout in blocks, with the one thing the widget would be showing
  // as live in brand colour. That is what distinguishes the previews in the picker: they are
  // different widgets, so they are different shapes. A round badge is a widget's status glyph.
  const row = (y: number, lit: boolean, wide = 360) =>
    `<circle cx="196" cy="${y + 44}" r="44" fill="${lit ? BRAND : dim}"/>
         <rect x="272" y="${y + 14}" width="${wide}" height="30" rx="15" fill="${dim}"/>
         <rect x="272" y="${y + 58}" width="${wide - 140}" height="22" rx="11" fill="${dim}"/>`;
  const tiles = `<rect x="152" y="420" width="348" height="150" rx="28" fill="${BRAND}"/>
         <rect x="524" y="420" width="348" height="150" rx="28" fill="${dim}"/>
         <rect x="152" y="594" width="348" height="150" rx="28" fill="${dim}"/>
         <rect x="524" y="594" width="348" height="150" rx="28" fill="${dim}"/>`;
  const bodies: Record<WidgetKind, string> = {
    // A badge and the station's name over the three modes, Away lit.
    guard: `${row(270, true, 420)}
         <rect x="152" y="470" width="224" height="250" rx="32" fill="${dim}"/>
         <rect x="400" y="470" width="224" height="250" rx="32" fill="${dim}"/>
         <rect x="648" y="470" width="224" height="250" rx="32" fill="${BRAND}"/>`,
    // The robot's badge and name with its charge beside them, then the three verbs with Clean lit:
    // a widget worth a picture is one with a robot working.
    vacuum: `${row(270, true, 340)}
         <rect x="752" y="300" width="120" height="56" rx="16" fill="${dim}"/>
         <rect x="152" y="470" width="224" height="250" rx="32" fill="${BRAND}"/>
         <rect x="400" y="470" width="224" height="250" rx="32" fill="${dim}"/>
         <rect x="648" y="470" width="224" height="250" rx="32" fill="${dim}"/>`,
    // One big knob, lit as locked, beside the lock's name, its state and its charge.
    lock: `<circle cx="300" cy="512" r="150" fill="${BRAND}"/>
         <rect x="500" y="410" width="300" height="34" rx="17" fill="${dim}"/>
         <rect x="500" y="472" width="240" height="64" rx="24" fill="${dim}"/>
         <rect x="500" y="566" width="150" height="40" rx="20" fill="${dim}"/>`,
    // A summary line, then the fleet as rows — the first one asking for attention.
    overview: `${row(240, true, 460)}
         <rect x="152" y="368" width="720" height="4" rx="2" fill="${dim}"/>
         ${row(400, false)}
         ${row(530, false)}
         ${row(660, false)}`,
    // A timeline: a spine through a column of badges, newest at the top.
    activity: `<rect x="190" y="290" width="12" height="440" rx="6" fill="${dim}"/>
         ${row(240, true, 420)}
         ${row(380, false, 420)}
         ${row(520, false, 420)}
         ${row(660, false, 420)}`,
    // A picture filling the card, its name across the top and the round shutter in the corner.
    snapshot: `<rect x="96" y="200" width="832" height="624" rx="56" fill="${dim}"/>
         <polygon points="96,700 360,470 560,640 700,540 928,720 928,768 96,768" fill="${BRAND}" opacity="0.55"/>
         <rect x="152" y="252" width="320" height="40" rx="20" fill="${card}"/>
         <circle cx="824" cy="720" r="64" fill="${card}"/>`,
    // The doorbell's badge and name over a two-column grid of replies, one just played.
    quickresponse: `${row(250, true, 420)}
         ${tiles}`,
    // The robot's badge, name and charge over a two-column grid of its scenes, one just started.
    scenes: `${row(250, true, 340)}
         <rect x="752" y="280" width="120" height="56" rx="16" fill="${dim}"/>
         ${tiles}`,
    // Two incident cards, the newer one linked: a chain of three names joined by arrows.
    incidents: `<rect x="152" y="250" width="720" height="250" rx="32" fill="${dim}"/>
         <rect x="152" y="250" width="16" height="250" fill="${BRAND}"/>
         <rect x="200" y="300" width="160" height="40" rx="20" fill="${card}"/>
         <rect x="390" y="300" width="160" height="40" rx="20" fill="${card}"/>
         <rect x="580" y="300" width="160" height="40" rx="20" fill="${card}"/>
         <rect x="200" y="400" width="120" height="44" rx="22" fill="${BRAND}"/>
         <rect x="340" y="400" width="120" height="44" rx="22" fill="${BRAND}"/>
         <rect x="152" y="540" width="720" height="200" rx="32" fill="${dim}"/>`,
    // A glowing bulb and its power button, the brightness bar, then the favourites with one playing.
    lights: `<circle cx="196" cy="300" r="44" fill="${BRAND}"/>
         <rect x="272" y="270" width="340" height="30" rx="15" fill="${dim}"/>
         <circle cx="828" cy="300" r="44" fill="${BRAND}"/>
         <rect x="152" y="392" width="720" height="20" rx="10" fill="${dim}"/>
         <rect x="152" y="392" width="480" height="20" rx="10" fill="${BRAND}"/>
         <rect x="152" y="460" width="348" height="120" rx="28" fill="${dim}"/>
         <rect x="524" y="460" width="348" height="120" rx="28" fill="${BRAND}"/>
         <rect x="152" y="604" width="348" height="120" rx="28" fill="${dim}"/>
         <rect x="524" y="604" width="348" height="120" rx="28" fill="${dim}"/>`,
    // A summary, then a meter per device, emptiest first.
    battery: `${row(240, true, 420)}
         <rect x="152" y="410" width="720" height="40" rx="20" fill="${dim}"/>
         <rect x="152" y="410" width="80" height="40" rx="20" fill="${BRAND}"/>
         <rect x="152" y="500" width="720" height="40" rx="20" fill="${dim}"/>
         <rect x="152" y="500" width="300" height="40" rx="20" fill="${BRAND}"/>
         <rect x="152" y="590" width="720" height="40" rx="20" fill="${dim}"/>
         <rect x="152" y="590" width="480" height="40" rx="20" fill="${BRAND}"/>
         <rect x="152" y="680" width="720" height="40" rx="20" fill="${dim}"/>
         <rect x="152" y="680" width="660" height="40" rx="20" fill="${BRAND}"/>`,
    // Four pictures, the most recent one framed.
    cameras: `<rect x="140" y="244" width="362" height="256" rx="28" fill="${BRAND}"/>
         <rect x="522" y="244" width="362" height="256" rx="28" fill="${dim}"/>
         <rect x="140" y="524" width="362" height="256" rx="28" fill="${dim}"/>
         <rect x="522" y="524" width="362" height="256" rx="28" fill="${dim}"/>`,
    // A summary, then a tile per sensor with the open one lit.
    sensors: `${row(240, true, 420)}
         ${tiles}`,
    // The vacuum widget's shape with a strip of lawn under it: the mower working.
    mower: `<rect x="152" y="744" width="720" height="28" rx="14" fill="${dim}"/>
         ${row(270, true, 340)}
         <rect x="752" y="300" width="120" height="56" rx="16" fill="${dim}"/>
         <rect x="152" y="470" width="224" height="250" rx="32" fill="${BRAND}"/>
         <rect x="400" y="470" width="224" height="250" rx="32" fill="${dim}"/>
         <rect x="648" y="470" width="224" height="250" rx="32" fill="${dim}"/>`,
    // A floor plan: rooms of different shades walled apart, the dock in a corner and the robot in one room.
    vacuummap: `${row(220, true, 340)}
         <rect x="152" y="350" width="720" height="440" rx="12" fill="${dim}"/>
         <rect x="172" y="370" width="330" height="190" rx="6" fill="${BRAND}" opacity="0.35"/>
         <rect x="522" y="370" width="330" height="190" rx="6" fill="${BRAND}" opacity="0.6"/>
         <rect x="172" y="580" width="680" height="190" rx="6" fill="${BRAND}" opacity="0.2"/>
         <circle cx="640" cy="465" r="30" fill="${BRAND}"/>
         <circle cx="640" cy="465" r="12" fill="${card}"/>`,
    // The robot's badge and name over rows of segmented choices, one lit in each, and a switch.
    vacuumsettings: `${row(210, true, 340)}
         <rect x="152" y="350" width="720" height="96" rx="24" fill="${dim}"/>
         <rect x="400" y="362" width="228" height="72" rx="18" fill="${BRAND}"/>
         <rect x="152" y="476" width="720" height="96" rx="24" fill="${dim}"/>
         <rect x="164" y="488" width="228" height="72" rx="18" fill="${BRAND}"/>
         <rect x="152" y="602" width="720" height="96" rx="24" fill="${dim}"/>
         <rect x="632" y="614" width="228" height="72" rx="18" fill="${BRAND}"/>
         <rect x="152" y="728" width="300" height="40" rx="20" fill="${dim}"/>
         <rect x="752" y="720" width="120" height="56" rx="28" fill="${BRAND}"/>`,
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
