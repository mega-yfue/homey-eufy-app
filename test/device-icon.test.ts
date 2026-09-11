import { test } from 'vitest';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { ICON_VARIANTS, iconFor } from '../lib/device-icon.js';
import { TILES, TILE_CAPABILITIES } from '../lib/routing.js';

const dev = (capabilities = []) => ({ has: (c) => capabilities.includes(c) });

/** The path `iconFor` returns is relative to the driver's assets folder; this is where it lands. */
const onDisk = (tile, icon) => `drivers/${tile}/assets${icon}`;

test('every tile resolves an icon, with or without a device to ask', () => {
  for (const tile of TILES) {
    assert.match(iconFor(tile, dev()), /^\/icons\/[a-z-]+\.svg$/, `${tile} with no capabilities`);
    assert.match(iconFor(tile, undefined), /^\/icons\/[a-z-]+\.svg$/, `${tile} with no device`);
  }
});

test('every variant the table can produce exists on disk', () => {
  for (const tile of TILES) {
    for (const variant of ICON_VARIANTS[tile]) {
      const path = `drivers/${tile}/assets/icons/${variant}.svg`;
      assert.ok(existsSync(path), `${path} is named by the icon table but not shipped`);
    }
  }
});

test('every shipped icon is one the table can produce — no orphans left behind', () => {
  for (const tile of TILES) {
    const named = new Set(ICON_VARIANTS[tile]);
    for (const file of readdirSync(`drivers/${tile}/assets/icons`)) {
      const variant = file.replace(/\.svg$/, '');
      assert.ok(named.has(variant), `drivers/${tile}/assets/icons/${file} is shipped but unreachable`);
    }
  }
});

test('every icon paints with currentColor, so Homey can theme it', () => {
  for (const tile of TILES) {
    for (const variant of ICON_VARIANTS[tile]) {
      const svg = readFileSync(`drivers/${tile}/assets/icons/${variant}.svg`, 'utf8');
      assert.match(svg, /<svg[^>]*viewBox="0 0 64 64"/, `${tile}/${variant} is not on the 64 grid`);
      assert.ok(svg.includes('fill="currentColor"'), `${tile}/${variant} hard-codes a colour`);
    }
  }
});

test('a rule only tests a capability its own tile can report', () => {
  // Guards the thing that would make a variant unreachable: a sensor rule asking about `ptz`, say.
  // Every capability a rule names has to be in the tile's own row of TILE_CAPABILITIES, which is the
  // app's statement of what a tile's devices can report at all.
  for (const tile of TILES) {
    const reportable = TILE_CAPABILITIES[tile];
    for (const variant of ICON_VARIANTS[tile]) {
      const reachable = reportable.some((c) => iconFor(tile, dev([c])) === `/icons/${variant}.svg`);
      const isFallback = variant === ICON_VARIANTS[tile][ICON_VARIANTS[tile].length - 1];
      assert.ok(reachable || isFallback, `${tile}/${variant} cannot be reached by any capability the tile reports`);
    }
  }
});

test('a sensor is drawn as what it senses', () => {
  assert.equal(iconFor('sensor', dev(['leak'])), '/icons/leak.svg');
  assert.equal(iconFor('sensor', dev(['smoke'])), '/icons/smoke.svg');
  assert.equal(iconFor('sensor', dev(['co'])), '/icons/co.svg');
  assert.equal(iconFor('sensor', dev(['contact'])), '/icons/contact.svg');
  assert.equal(iconFor('sensor', dev(['motion'])), '/icons/motion.svg');
  // Neither of the five: a sensor reporting only its battery still gets a glyph.
  assert.equal(iconFor('sensor', dev(['battery'])), '/icons/sensor.svg');
});

test('a combined smoke and CO alarm is drawn as a smoke alarm', () => {
  assert.equal(iconFor('sensor', dev(['smoke', 'co'])), '/icons/smoke.svg');
});

test('a camera is drawn by its shape, and the moving head wins over the lamp', () => {
  assert.equal(iconFor('camera', dev(['camera', 'ptz', 'light', 'battery'])), '/icons/pan-tilt.svg');
  assert.equal(iconFor('camera', dev(['camera', 'light', 'battery'])), '/icons/spotlight.svg');
  assert.equal(iconFor('camera', dev(['camera', 'battery'])), '/icons/battery.svg');
  assert.equal(iconFor('camera', dev(['camera', 'video'])), '/icons/wired.svg');
});

test('a doorbell is drawn by how it is powered', () => {
  assert.equal(iconFor('doorbell', dev(['doorbell', 'battery'])), '/icons/battery.svg');
  assert.equal(iconFor('doorbell', dev(['doorbell'])), '/icons/wired.svg');
});

test('a station that arms is a hub; one that does nothing but chime is a chime', () => {
  assert.equal(iconFor('station', dev(['arming', 'storage'])), '/icons/hub.svg');
  // A HomeBase that has not reported arming yet must not be demoted to a chime by omission.
  assert.equal(iconFor('station', dev(['storage'])), '/icons/hub.svg');
  assert.equal(iconFor('station', dev(['siren'])), '/icons/chime.svg');
});

test('a vacuum with a dock is drawn with its dock', () => {
  assert.equal(iconFor('vacuum', dev(['vacuum_clean', 'vacuum_dock'])), '/icons/dock.svg');
  assert.equal(iconFor('vacuum', dev(['vacuum_clean'])), '/icons/robot.svg');
});

test('the path a pair entry carries resolves to a file Homey can read', () => {
  const icon = iconFor('sensor', dev(['leak']));
  assert.ok(existsSync(onDisk('sensor', icon)), `${onDisk('sensor', icon)} does not exist`);
});
