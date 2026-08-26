/**
 * Render the App Store and driver imagery.
 *
 * Committed as a generator rather than as binaries nobody can edit: the images are derived from the
 * same glyphs the driver icons use, so the store listing, the device picker and the app icon cannot
 * drift apart, and a colour change is one line rather than twenty files.
 *
 *   npx tsx tools/gen-assets.ts
 *
 * Deliberately no product photography and no eufy wordmark. The app is independent and unofficial;
 * imagery that looked like eufy's own would imply otherwise. These are geometric device silhouettes.
 */

import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const BRAND = '#2a6185';
const BRAND_DEEP = '#16344a';
const BRAND_LIFT = '#3d7ea6';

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

/** The shared background: a soft diagonal wash so the flat glyph has something to sit on. */
function ground(w: number, h: number, id: string): string {
  return `
  <defs>
    <linearGradient id="bg-${id}" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="${BRAND_LIFT}"/>
      <stop offset="0.55" stop-color="${BRAND}"/>
      <stop offset="1" stop-color="${BRAND_DEEP}"/>
    </linearGradient>
    <radialGradient id="glow-${id}" cx="0.5" cy="0.42" r="0.62">
      <stop offset="0" stop-color="#ffffff" stop-opacity="0.16"/>
      <stop offset="1" stop-color="#ffffff" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="${w}" height="${h}" fill="url(#bg-${id})"/>
  <rect width="${w}" height="${h}" fill="url(#glow-${id})"/>`;
}

/**
 * Place a 64-grid glyph at a given centre and size.
 *
 * `color`, not `fill`: the driver icons paint with `fill="currentColor"` so they adapt to wherever
 * they are used, and `currentColor` resolves against the CSS `color` property. Setting `fill` on the
 * group does nothing — the glyphs come out black on a blue ground, which reads as a bug.
 */
function place(glyph: string, cx: number, cy: number, size: number, opacity = 1): string {
  const s = size / 64;
  return `<g transform="translate(${cx - size / 2} ${cy - size / 2}) scale(${s})" color="#ffffff" opacity="${opacity}">${glyph}</g>`;
}

/**
 * The app image: the camera front and centre, the rest of the ecosystem arranged around it.
 *
 * The whole pitch of the app is that it is one app for everything, so the image is a family rather
 * than a single device — and the camera leads because it is what most people install this for.
 */
function appImage(w: number, h: number, g: Map<string, string>): string {
  const hero = h * 0.40;
  const heroY = h * 0.36;

  // A single evenly-spaced row rather than an arc. An arc scattered the glyphs and pushed the
  // outermost ones off the edge at 250x175, which is the size most people actually see.
  const row = ['doorbell', 'station', 'lock', 'sensor', 'vacuum', 'light'];
  const inset = w * 0.10;
  const step = (w - inset * 2) / (row.length - 1);
  const rowY = h * 0.76;
  const small = h * 0.155;

  const supporting = row
    .map((name, i) => place(g.get(name) ?? '', inset + step * i, rowY, small, 0.72))
    .join('\n');

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
${ground(w, h, 'app')}
<line x1="${inset}" y1="${h * 0.605}" x2="${w - inset}" y2="${h * 0.605}"
      stroke="#ffffff" stroke-opacity="0.16" stroke-width="${Math.max(1, h * 0.004)}"/>
${place(g.get('camera') ?? '', w / 2, heroY, hero)}
${supporting}
</svg>`;
}

/** A driver image: its own glyph, centred, nothing else. */
function driverImage(size: number, glyph: string, id: string): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">
${ground(size, size, `d-${id}`)}
${place(glyph, size / 2, size / 2, size * 0.52)}
</svg>`;
}

/**
 * A widget preview: simple shapes, no text, per Homey's guidance — it is meant to suggest the shape
 * of the widget in the picker, not to be a screenshot of it.
 */
function widgetPreview(kind: 'camera' | 'guard', dark: boolean): string {
  const size = 1024;
  const bg = dark ? '#15191d' : '#f3f5f7';
  const card = dark ? '#1f262d' : '#ffffff';
  const dim = dark ? '#33404b' : '#dfe5ea';

  const body =
    kind === 'camera'
      ? `<rect x="152" y="252" width="720" height="440" rx="36" fill="${BRAND}"/>
         <circle cx="512" cy="452" r="96" fill="${card}" opacity="0.92"/>
         <circle cx="512" cy="452" r="42" fill="${BRAND_DEEP}"/>
         <rect x="152" y="606" width="720" height="86" rx="0" fill="#000000" opacity="0.22"/>`
      : `<rect x="152" y="300" width="720" height="120" rx="24" fill="${dim}"/>
         <rect x="152" y="470" width="224" height="180" rx="28" fill="${dim}"/>
         <rect x="400" y="470" width="224" height="180" rx="28" fill="${dim}"/>
         <rect x="648" y="470" width="224" height="180" rx="28" fill="${BRAND}"/>`;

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

// App Store images. Homey requires exactly these dimensions.
for (const [name, w, h] of [
  ['small', 250, 175],
  ['large', 500, 350],
  ['xlarge', 1000, 700],
] as const) {
  await write(appImage(w, h, g), join(ROOT, 'assets', 'images', `${name}.png`));
  count += 1;
}

// Driver images: 75x75 in the picker list, 500x500 on the detail page.
for (const [id, glyph] of g) {
  for (const [name, size] of [
    ['small', 75],
    ['large', 500],
  ] as const) {
    await write(driverImage(size, glyph, id), join(ROOT, 'drivers', id, 'assets', 'images', `${name}.png`));
    count += 1;
  }
}

// Widget previews: 1024x1024, one per theme.
for (const kind of ['camera', 'guard'] as const) {
  await write(widgetPreview(kind, true), join(ROOT, 'widgets', kind, 'preview-dark.png'));
  await write(widgetPreview(kind, false), join(ROOT, 'widgets', kind, 'preview-light.png'));
  count += 2;
}

console.log(`rendered ${count} images from ${g.size} driver glyphs`);
