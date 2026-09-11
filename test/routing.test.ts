import { test } from 'vitest';
import assert from 'node:assert/strict';
import { CATCH_ALL, CODECS, DRIVER_TILES, HOMEY_CLASS, TILES, TILE_CAPABILITIES, UNSUPPORTED, tileFor } from '../lib/routing.js';
import { readFileSync, readdirSync } from 'node:fs';

const dev = (capabilities = []) => ({ has: (c) => capabilities.includes(c) });

test('every SDK codec is either routed to a tile or explicitly unsupported', () => {
  for (const codec of CODECS) {
    // Give the device the capability its codec implies, as a real one would report.
    const caps = codec === 'camera' ? ['camera'] : [];
    const tile = tileFor({ codec, capabilities: caps }, dev(caps));
    assert.ok(
      tile !== null || codec in UNSUPPORTED,
      `codec "${codec}" routes nowhere and is not listed in UNSUPPORTED`,
    );
  }
});

test('every driver the app declares has a folder on disk', () => {
  const onDisk = new Set(readdirSync('drivers', { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name));
  for (const tile of DRIVER_TILES) assert.ok(onDisk.has(tile), `driver "${tile}" has no drivers/${tile}`);
});

test('every driver on disk is one the app declares', () => {
  const onDisk = readdirSync('drivers', { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  for (const d of onDisk) assert.ok(DRIVER_TILES.includes(d), `drivers/${d} is not a driver the app declares`);
});

test('the catch-all is a driver, never something the table routes a device into', () => {
  // It takes every category; nothing IS one. A device paired there keeps the category the table
  // gives it, which is what picks its capabilities, its glyph and its Homey class.
  assert.ok(!TILES.includes(CATCH_ALL), 'the catch-all leaked into the category tiles');
  assert.ok(DRIVER_TILES.includes(CATCH_ALL));
  for (const codec of CODECS) {
    for (const caps of [[], ['camera'], ['doorbell'], ['lock'], ['video']]) {
      assert.notEqual(tileFor({ codec }, dev(caps)), CATCH_ALL);
    }
  }
});

test("the catch-all's capability row is exactly the union of the nine", () => {
  // Its Flow cards are generated from this row, so a capability added to a category and not reaching
  // here is a card the category tile offers and the catch-all silently does not.
  const union = new Set(TILES.flatMap((tile) => TILE_CAPABILITIES[tile]));
  assert.deepEqual([...TILE_CAPABILITIES[CATCH_ALL]].sort(), [...union].sort());
});

test('every category names the Homey class its own driver declares', () => {
  // The catch-all sets these at runtime because it has no static class of its own. If this table and
  // the manifests disagreed, a device paired through the catch-all would present differently from the
  // same device paired through its category tile.
  for (const tile of TILES) {
    const manifest = JSON.parse(readFileSync(`drivers/${tile}/driver.compose.json`, 'utf8'));
    assert.equal(HOMEY_CLASS[tile], manifest.class, `HOMEY_CLASS.${tile} does not match drivers/${tile}`);
  }
});

test('every Homey class named is one Homey actually has', () => {
  const known = new Set(
    readdirSync('node_modules/homey-lib/assets/device/classes').map((f) => f.replace(/\.json$/, '')),
  );
  for (const tile of TILES) assert.ok(known.has(HOMEY_CLASS[tile]), `"${HOMEY_CLASS[tile]}" is not a Homey class`);
  const catchAll = JSON.parse(readFileSync(`drivers/${CATCH_ALL}/driver.compose.json`, 'utf8'));
  assert.ok(known.has(catchAll.class), `the catch-all declares "${catchAll.class}", which is not a Homey class`);
});

test('a doorbell is claimed by the doorbell tile, not the camera tile', () => {
  const d = dev(['camera', 'video', 'doorbell']);
  assert.equal(tileFor({ codec: 'camera' }, d), 'doorbell');
});

test('a camera without the doorbell capability is claimed by the camera tile', () => {
  assert.equal(tileFor({ codec: 'camera' }, dev(['camera', 'video'])), 'camera');
});

test('a camera known only by capability "video" still routes', () => {
  assert.equal(tileFor({ codec: 'camera' }, dev(['video'])), 'camera');
});

test('an unknown device that fell through to the camera default is NOT offered as a camera', () => {
  // The SDK classifier always returns a concrete codec and defaults to "camera". A device with no
  // camera evidence must not be presented as one.
  assert.equal(tileFor({ codec: 'camera' }, dev([])), null);
});

test('no device is claimed by two tiles', () => {
  const combos = [
    ['camera'], ['video'], ['camera', 'doorbell'], ['doorbell'], [], ['lock'], ['battery'],
  ];
  for (const codec of CODECS) {
    for (const caps of combos) {
      const matches = TILES.filter((t) => tileFor({ codec }, dev(caps)) === t);
      assert.ok(matches.length <= 1, `codec=${codec} caps=[${caps}] matched ${matches.join(', ')}`);
    }
  }
});

test('printers are deliberately unsupported rather than silently dropped', () => {
  assert.equal(tileFor({ codec: 'printer' }, dev([])), null);
  assert.ok(UNSUPPORTED.printer);
});

test('a manifest with no codec routes nowhere instead of throwing', () => {
  assert.equal(tileFor({}, dev([])), null);
  assert.equal(tileFor(null), null);
});
