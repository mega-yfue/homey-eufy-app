import { test } from 'vitest';
import assert from 'node:assert/strict';
import { STANDARD } from '../lib/capability-map.js';
import { TILES, TILE_CAPABILITIES, type Tile } from '../lib/routing.js';

/**
 * Two properties on ONE device may share a Homey capability only where they answer the same
 * question, and one of them wins by accident.
 *
 * `capabilitiesFor` resolves a duplicate standard id first-wins, off `describe().details` order. That
 * is fine when both properties mean the same thing — the user sees one battery level either way — and
 * it is a silent bug when they do not: a Floodlight Cam once got a single `onoff` that turned off
 * either the camera or the spotlight, decided by whichever the manifest happened to list first.
 *
 * Each entry states why the duplicate is harmless. Anything not listed here fails.
 */
const SAME_FACT: Readonly<Record<string, string>> = {
  'lock.battery + battery.battery':
    'both are this lock’s charge; the SDK reads it from two params and either answers "how full".',
  'vacuum_clean.battery + battery.battery':
    'the clean line keeps its own charge param, deliberately not the security one — same question.',
  'mower.battery + battery.battery': 'the mower keeps its own charge param — same question.',
  'keypad.charging + battery.charging': 'both mean "is it charging"; the keypad reports it on its own param.',
  'keypad.batteryLow + battery.batteryLow':
    'both mean "the battery is low"; the keypad’s param is unexposed, so only the battery read reaches a device.',
  'camera.wifiRssi + link.rssi': 'both are this camera’s Wi-Fi signal; the camera reports it on its own param.',
};

/** Every standard mapping a tile's devices could carry, grouped by the Homey capability it claims. */
function claimsFor(tile: Tile): Map<string, string[]> {
  const byId = new Map<string, string[]>();
  for (const capability of TILE_CAPABILITIES[tile]) {
    for (const [key, entry] of Object.entries(STANDARD)) {
      if (!key.startsWith(`${capability}.`)) continue;
      byId.set(entry.id, [...(byId.get(entry.id) ?? []), key]);
    }
  }
  return byId;
}

test('no two properties on one device claim the same Homey capability by accident', () => {
  const unexplained: string[] = [];
  for (const tile of TILES) {
    for (const [id, keys] of claimsFor(tile)) {
      if (keys.length < 2) continue;
      const reason = SAME_FACT[keys.join(' + ')];
      if (!reason) unexplained.push(`${tile}: ${id} ← ${keys.join(' + ')}`);
    }
  }
  assert.deepEqual(
    unexplained,
    [],
    `these would resolve first-wins, off manifest order:\n  ${unexplained.join('\n  ')}\n` +
      'Map one of them to a generated capability, or add it to SAME_FACT with the reason.',
  );
});

test('a floodlight camera’s on/off is the camera, and its spotlight is its own control', () => {
  // The case that prompted all this: `light` is detected off genuine spotlight params, so a
  // Floodlight Cam carries both capabilities and both used to claim `onoff`.
  assert.equal(STANDARD['camera.enabled']?.id, 'onoff');
  assert.equal(STANDARD['light.light'], undefined, 'a spotlight is not the device’s power');
  // And its brightness went with it: Homey renders `dim` as the brightness of whatever `onoff`
  // switches, so a camera `onoff` beside a spotlight `dim` would be the same lie, quieter.
  assert.equal(STANDARD['light.brightness'], undefined);
});

test('a bulb keeps both, because there the pair is coherent', () => {
  assert.equal(STANDARD['smart_light.lightPower']?.id, 'onoff');
  assert.equal(STANDARD['smart_light.lightBrightness']?.id, 'dim');
});

test('a robot’s power switch is not offered as the thing that starts it', () => {
  // The SDK is explicit that `power` is the power switch and NOT a way to start a job —
  // `startCleaning` is that. Beside `vacuumcleaner_state`, an `onoff` reads as start/stop.
  assert.equal(STANDARD['vacuum_clean.power'], undefined);
  assert.equal(STANDARD['vacuum_clean.activity']?.id, 'vacuumcleaner_state');
});

test('a lock’s state is its own capability, not a switch', () => {
  // `locked` is claimed once, by the one property that means it — nothing else in the tile wants it.
  assert.equal(STANDARD['lock.locked']?.id, 'locked');
  assert.deepEqual(claimsFor('lock').get('locked'), ['lock.locked']);
});

test('every demoted property still reaches the user, as a control of its own', () => {
  // Demoting must not delete a control. Each becomes a generated capability instead.
  for (const key of ['light.light', 'light.brightness', 'vacuum_clean.power']) {
    assert.equal(STANDARD[key], undefined, `${key} should not be a standard mapping`);
  }
});
