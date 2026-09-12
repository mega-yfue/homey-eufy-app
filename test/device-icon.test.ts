import { test } from 'vitest';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { iconFor, variantsFor } from '../lib/device-icon.js';
import { TILES, TILE_CAPABILITIES } from '../lib/routing.js';

const dev = (capabilities = []) => ({ has: (c) => capabilities.includes(c) });

/** The path `iconFor` returns is relative to the driver's assets folder; this is where it lands. */
const onDisk = (tile, icon) => `drivers/${tile}/assets${icon}`;

test('a device no rule claims gets no icon, so Homey draws the driver’s own', () => {
  // The third tier is Homey's: a pairing entry with no `icon` is drawn with
  // `drivers/<tile>/assets/icon.svg`. Every glyph a tile used to carry for "none of the above" was a
  // copy of exactly that file, so naming one added a file and said nothing.
  //
  // `station` is the one tile excluded, and deliberately: its only rule tests for the ABSENCE of
  // `arming` and `storage`, so a probe reporting nothing satisfies it and is drawn as a chime. That
  // is the rule's own subject — see lib/device-icon.ts — not a fallback reached by accident.
  for (const tile of TILES.filter((t) => t !== 'station')) {
    assert.equal(iconFor(tile, dev()), null, `${tile} with no capabilities`);
    assert.equal(iconFor(tile, undefined), null, `${tile} with no device`);
  }
});

test('every icon a rule does produce is a path Homey can resolve', () => {
  for (const tile of TILES) {
    for (const variant of variantsFor(tile)) {
      assert.match(`/icons/${variant}.svg`, /^\/icons\/[a-z-]+\.svg$/, `${tile}/${variant}`);
    }
  }
});

test('every tile has a driver icon for the devices no rule claims', () => {
  for (const tile of TILES) {
    const path = `drivers/${tile}/assets/icon.svg`;
    assert.ok(existsSync(path), `${path} is the fallback for the whole tile and is not shipped`);
  }
});

test('every variant the table can produce exists on disk', () => {
  for (const tile of TILES) {
    for (const variant of variantsFor(tile)) {
      const path = `drivers/${tile}/assets/icons/${variant}.svg`;
      assert.ok(existsSync(path), `${path} is named by the icon table but not shipped`);
    }
  }
});

test('every shipped icon is one the table can produce — no orphans left behind', () => {
  for (const tile of TILES) {
    const named = new Set(variantsFor(tile));
    // A tile with no rules ships no `icons/` folder at all: its devices are all drawn by the driver.
    if (!existsSync(`drivers/${tile}/assets/icons`)) {
      assert.equal(named.size, 0, `${tile} names variants but ships no icons folder`);
      continue;
    }
    for (const file of readdirSync(`drivers/${tile}/assets/icons`)) {
      const variant = file.replace(/\.svg$/, '');
      assert.ok(named.has(variant), `drivers/${tile}/assets/icons/${file} is shipped but unreachable`);
    }
  }
});

test('every icon paints with currentColor, so Homey can theme it', () => {
  for (const tile of TILES) {
    for (const variant of variantsFor(tile)) {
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
    for (const variant of variantsFor(tile)) {
      const reachable = reportable.some((c) => iconFor(tile, dev([c])) === `/icons/${variant}.svg`);
      assert.ok(reachable, `${tile}/${variant} cannot be reached by any capability the tile reports`);
    }
  }
});

test('a sensor is drawn as what it senses', () => {
  assert.equal(iconFor('sensor', dev(['leak'])), '/icons/leak.svg');
  assert.equal(iconFor('sensor', dev(['smoke'])), '/icons/smoke.svg');
  assert.equal(iconFor('sensor', dev(['co'])), '/icons/co.svg');
  assert.equal(iconFor('sensor', dev(['contact'])), '/icons/contact.svg');
  assert.equal(iconFor('sensor', dev(['motion'])), '/icons/motion.svg');
  // Neither of the five: a sensor reporting only its battery is drawn with the sensor driver's icon.
  assert.equal(iconFor('sensor', dev(['battery'])), null);
});

test('a combined smoke and CO alarm is drawn as a smoke alarm', () => {
  assert.equal(iconFor('sensor', dev(['smoke', 'co'])), '/icons/smoke.svg');
});

test('a camera is drawn by its shape, and the moving head wins over the lamp', () => {
  assert.equal(iconFor('camera', dev(['camera', 'ptz', 'light', 'battery'])), '/icons/pan-tilt.svg');
  assert.equal(iconFor('camera', dev(['camera', 'light', 'battery'])), '/icons/spotlight.svg');
  assert.equal(iconFor('camera', dev(['camera', 'battery'])), '/icons/battery.svg');
  // A mains camera is the shape the camera driver already draws, so it carries no icon of its own.
  assert.equal(iconFor('camera', dev(['camera', 'video'])), null);
});

test('a doorbell is drawn by how it is powered', () => {
  assert.equal(iconFor('doorbell', dev(['doorbell', 'battery'])), '/icons/battery.svg');
  assert.equal(iconFor('doorbell', dev(['doorbell'])), null);
});

test('a station that arms is a hub; one that does nothing but chime is a chime', () => {
  // The hub IS the station driver's own icon, so a HomeBase carries none of its own.
  assert.equal(iconFor('station', dev(['arming', 'storage'])), null);
  // A HomeBase that has not reported arming yet must not be demoted to a chime by omission.
  assert.equal(iconFor('station', dev(['storage'])), null);
  assert.equal(iconFor('station', dev(['siren'])), '/icons/chime.svg');
});

test('a vacuum with a dock is drawn with its dock', () => {
  assert.equal(iconFor('vacuum', dev(['vacuum_clean', 'vacuum_dock'])), '/icons/dock.svg');
  assert.equal(iconFor('vacuum', dev(['vacuum_clean'])), null);
});

test('the path a pair entry carries resolves to a file Homey can read', () => {
  const icon = iconFor('sensor', dev(['leak']));
  assert.ok(icon);
  assert.ok(existsSync(onDisk('sensor', icon)), `${onDisk('sensor', icon)} does not exist`);
});
