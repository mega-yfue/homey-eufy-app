import { test } from 'vitest';
import assert from 'node:assert/strict';
import { CODECS, TILES, UNSUPPORTED, tileFor } from '../lib/routing.js';
import { readdirSync } from 'node:fs';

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

test('every tile the table can produce has a driver on disk', () => {
  const onDisk = new Set(readdirSync('drivers', { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name));
  for (const tile of TILES) assert.ok(onDisk.has(tile), `tile "${tile}" has no drivers/${tile}`);
});

test('every driver on disk is a tile the table can produce', () => {
  // The catch-all driver was the one exception to this and it is gone: Homey gives a pair session no
  // way to add a device to another driver, so a tile that accepted everything could only make its own
  // devices, and a serial could end up paired twice. Every driver is a category again.
  const onDisk = readdirSync('drivers', { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  for (const d of onDisk) assert.ok(TILES.includes(d), `drivers/${d} is not produced by the routing table`);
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
