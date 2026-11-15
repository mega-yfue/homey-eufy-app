import { test } from 'vitest';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { ICON_NAMES, capabilityIconFor, iconNameFor } from '../lib/capability-icon.js';

const DIR = '.homeycompose/capabilities';
const ICONS = 'assets/capabilities';

const files = readdirSync(DIR).filter((f) => f.endsWith('.json'));
const defs = Object.fromEntries(
  files.map((f) => [f.replace('.json', ''), JSON.parse(readFileSync(`${DIR}/${f}`, 'utf8')) as { icon?: string }]),
);

/**
 * The definitions the generator leaves frozen, so they are the ones with no icon.
 *
 * A retired id is verbatim what was last generated — see `RETIRED` in `tools/gen-capabilities.ts`.
 * Nothing is assigned one to draw, so an icon would be a change to a frozen definition for a row no
 * device is given.
 */
const RETIRED = new Set([
  // This app's own two controls, not an SDK change: driver settings again, with their definitions
  // frozen so `adoptPreferences` can still remove them from a device that carries one. See
  // lib/preferences.ts.
  'eufy_live_video',
  'eufy_detection_clear',
  // Also not an SDK change: the dog detections are presented as a pet, because eufy's own app offers
  // one switch for them. See PRESENTED_AS in lib/detection.ts.
  'eufy_detect_dog',
  'eufy_camera_videoquality',
  'eufy_co_lastseen',
  'eufy_contact_lastseen',
  'eufy_leak_lastseen',
  'eufy_smoke_lastseen',
  'eufy_person_detection_persondetected',
  'eufy_person_detection_persondetection',
  'eufy_ptz_panangle',
  'eufy_ptz_tiltangle',
  'eufy_storage_sdcard',
  'eufy_storage_storagefree',
  'eufy_storage_storagetotal',
]);

test('every live capability carries the icon its id resolves to', () => {
  const live = Object.entries(defs).filter(([id]) => !RETIRED.has(id));
  assert.ok(live.length > 0, 'no live capability definitions on disk');
  for (const [id, def] of live) {
    assert.equal(def.icon, capabilityIconFor(id), `${id} has the wrong icon — run \`npm run gen:capabilities\``);
  }
});

test('a retired definition stays frozen, icon included', () => {
  for (const id of RETIRED) {
    if (!defs[id]) continue;
    assert.equal(defs[id].icon, undefined, `${id} is retired and must stay verbatim what was last generated`);
  }
});

test('every glyph the tables can name is shipped', () => {
  for (const name of ICON_NAMES) {
    assert.ok(existsSync(`${ICONS}/${name}.svg`), `${ICONS}/${name}.svg is named but not vendored — run \`npm run gen:icons\``);
  }
});

test('every shipped glyph is one the tables can name — no orphans left behind', () => {
  const named = new Set(ICON_NAMES);
  for (const file of readdirSync(ICONS)) {
    if (file === 'LICENSE') continue;
    const name = file.replace(/\.svg$/, '');
    assert.ok(named.has(name), `${ICONS}/${file} is shipped but unreachable`);
  }
});

test('the glyphs ship with the licence they are used under', () => {
  const licence = readFileSync(`${ICONS}/LICENSE`, 'utf8');
  assert.match(licence, /MIT License/i);
  assert.match(licence, /Bootstrap Authors/);
});

test('every glyph paints with currentColor, so Homey can theme it', () => {
  for (const name of ICON_NAMES) {
    const svg = readFileSync(`${ICONS}/${name}.svg`, 'utf8');
    assert.match(svg, /currentColor/, `${name}.svg paints a fixed colour`);
  }
});

test('the mapping is total — no id falls through without a glyph', () => {
  // Including shapes no current property has: a capability the SDK adds after this ships must still
  // resolve, which is why the fallbacks exist at all.
  for (const id of [...Object.keys(defs), 'eufy_camera_somethingnew', 'eufy_brand_new_capability_member', '']) {
    assert.ok(ICON_NAMES.includes(iconNameFor(id)), `${id} resolved to a glyph outside the vendored set`);
  }
});
