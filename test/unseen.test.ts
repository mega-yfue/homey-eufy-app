import { test } from 'vitest';
import assert from 'node:assert/strict';
import { describedByReportsAlone, unseenInstalled, UNSEEN_AFTER_MS } from '../lib/capability-map.js';

const installed = ['alarm_motion', 'eufy_detect_crying', 'eufy_detect_sound', 'eufy_detect_ring'];
const seen = new Set(['alarm_motion', 'eufy_detect_ring']);

test('a row no pass of the run described goes once the window has passed', () => {
  assert.deepEqual(unseenInstalled(installed, seen, 0, UNSEEN_AFTER_MS, false), ['eufy_detect_crying', 'eufy_detect_sound']);
});

test('nothing goes before the window has passed: a cold start describes a fraction of the device', () => {
  assert.deepEqual(unseenInstalled(installed, seen, 0, UNSEEN_AFTER_MS - 1, false), []);
});

test('nothing goes before the run has described the device at all', () => {
  assert.deepEqual(unseenInstalled(installed, new Set(), undefined, Number.MAX_SAFE_INTEGER, false), []);
});

test('a row described once in the run stays, however long ago', () => {
  assert.deepEqual(unseenInstalled(['eufy_detect_ring'], seen, 0, 10 * UNSEEN_AFTER_MS, false), []);
});

test('a device described by its reports alone loses nothing, however quiet the run', () => {
  const robot = ['vacuumcleaner_state', 'measure_battery', 'eufy_vacuum_clean_childlock'];
  assert.deepEqual(unseenInstalled(robot, new Set(['eufy_vacuum_clean_childlock']), 0, 10 * UNSEEN_AFTER_MS, true), []);
});

test('a device on the realtime roster is described by its reports alone; one off it is not', () => {
  const client = { getMqttDevices: () => [{ sn: 'T2081P0000000000' }] };
  assert.equal(describedByReportsAlone(client, 'T2081P0000000000'), true);
  assert.equal(describedByReportsAlone(client, 'T8214P0000000000'), false);
  assert.equal(describedByReportsAlone(undefined, 'T8214P0000000000'), true);
});
