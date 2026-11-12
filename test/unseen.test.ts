import { test } from 'vitest';
import assert from 'node:assert/strict';
import { unseenInstalled, UNSEEN_AFTER_MS } from '../lib/capability-map.js';

const installed = ['alarm_motion', 'eufy_detect_crying', 'eufy_detect_sound', 'eufy_detect_ring'];
const seen = new Set(['alarm_motion', 'eufy_detect_ring']);

test('a row no pass of the run described goes once the window has passed', () => {
  assert.deepEqual(unseenInstalled(installed, seen, 0, UNSEEN_AFTER_MS), ['eufy_detect_crying', 'eufy_detect_sound']);
});

test('nothing goes before the window has passed: a cold start describes a fraction of the device', () => {
  assert.deepEqual(unseenInstalled(installed, seen, 0, UNSEEN_AFTER_MS - 1), []);
});

test('nothing goes before the run has described the device at all', () => {
  assert.deepEqual(unseenInstalled(installed, new Set(), undefined, Number.MAX_SAFE_INTEGER), []);
});

test('a row described once in the run stays, however long ago', () => {
  assert.deepEqual(unseenInstalled(['eufy_detect_ring'], seen, 0, 10 * UNSEEN_AFTER_MS), []);
});
