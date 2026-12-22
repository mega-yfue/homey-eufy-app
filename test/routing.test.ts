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

test('a codec with no tile says why, in UNSUPPORTED', () => {
  // The half the totality test above cannot check: it accepts "routed OR unsupported", so a codec
  // could satisfy it with an empty reason. Every one that routes nowhere has to say what it is.
  for (const codec of CODECS) {
    // Same convention as the totality test above: give the device the capability its codec implies,
    // so a bare `camera` probe is not counted as unroutable when it is only unidentified.
    const caps = codec === 'camera' ? ['camera'] : [];
    if (tileFor({ codec, capabilities: caps }, dev(caps)) !== null) continue;
    const reason = UNSUPPORTED[codec];
    assert.ok(reason && reason.trim().length > 10, `codec "${codec}" is unsupported without a reason`);
  }
});

test('a Smart Display has a tile of its own, on its codec alone', () => {
  // It did not, and the reason it now does is that the SDK models something: while a display resolved to
  // `info` and nothing else, a tile for it would have been a device with no readings, no controls and no
  // Flow cards. It reports its charge, so there is something to show.
  assert.ok(CODECS.includes('display'), 'the SDK reports a `display` codec');
  assert.equal(tileFor({ codec: 'display', capabilities: ['display', 'info'] }, dev(['display', 'info'])), 'display');
  assert.equal(UNSUPPORTED.display, undefined, 'the display is offered now, so it must not also be excused');
  // No capability test, unlike `camera`: `display` is never the classifier's default for something it
  // failed to recognise — it is reached only from the T87Ax model prefix — so the codec alone is enough,
  // and a display that has not reported its params yet still pairs.
  assert.equal(tileFor({ codec: 'display', capabilities: [] }, dev([])), 'display');
});

test('every tile the table can produce has a driver on disk', () => {
  const onDisk = new Set(readdirSync('drivers', { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name));
  for (const tile of TILES) assert.ok(onDisk.has(tile), `tile "${tile}" has no drivers/${tile}`);
});

test('every driver on disk is a tile the table can produce', () => {
  // The catch-all driver was the one exception to this and it is gone: Homey gives a pair session no
  // way to add a device to another driver, so a tile that accepted everything could only make its own
  // devices, and a serial could end up paired twice. Every driver is a category again.
  // `__*-probe` folders are planted for a moment by test/pair-routing.test.ts, which vitest runs in
  // parallel with this file; they are not drivers.
  const onDisk = readdirSync('drivers', { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith('__'))
    .map((e) => e.name);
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

test('a Wi-Fi Doorbell Chime 2 is not offered as a camera, though the SDK resolves it as one', () => {
  const caps = ['video', 'snapshot', 'motion', 'camera', 'audio', 'arming', 'info'];
  assert.equal(tileFor({ sn: 'T8026P0000000000', codec: 'camera' }, dev(caps)), null);
  assert.equal(tileFor({ sn: 'T8114P0000000000', codec: 'camera' }, dev(caps)), 'camera');
  assert.equal(tileFor({ sn: 'T8026P0000000000', codec: 'station' }, dev(['arming', 'info'])), 'station');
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

test('trackers are deliberately unsupported: they report nothing a tile could show', () => {
  assert.equal(tileFor({ codec: 'tracker' }, dev([])), null);
  assert.ok(UNSUPPORTED.tracker);
});

test('a manifest with no codec routes nowhere instead of throwing', () => {
  assert.equal(tileFor({}, dev([])), null);
  assert.equal(tileFor(null), null);
});
