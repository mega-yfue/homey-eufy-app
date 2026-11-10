import { test } from 'vitest';
import assert from 'node:assert/strict';
import { modelRefusedCapabilities, modelRefusedInstalled } from '../lib/capability-map.js';

const S350 = { model: 'T8416', codec: 'camera', capabilities: ['camera', 'ptz'] } as const;

test('an S350 paired with spotlight rows loses them: the SDK refuses a light on its model', () => {
  assert.deepEqual(modelRefusedCapabilities(S350), ['light']);
  const installed = ['eufy_camera_enabled', 'eufy_light_light', 'eufy_light_brightness', 'measure_battery'];
  assert.deepEqual(modelRefusedInstalled(installed, S350), ['eufy_light_light', 'eufy_light_brightness']);
});

test('a camera whose spotlight is still to be reported keeps its rows', () => {
  const floodlight = { model: 'T8425', codec: 'camera', capabilities: ['camera'] } as const;
  assert.deepEqual(modelRefusedCapabilities(floodlight), []);
  assert.deepEqual(modelRefusedInstalled(['eufy_light_light'], floodlight), []);
});

test('a capability found by device type is never named, on any camera', () => {
  const cam = { model: 'T8410', codec: 'camera', capabilities: ['camera'] } as const;
  assert.deepEqual(modelRefusedCapabilities(cam), []);
  assert.deepEqual(modelRefusedInstalled(['eufy_ptz_preset', 'eufy_doorbell_ringtonevolume'], cam), []);
});

test('a unit with no model names nothing', () => {
  assert.deepEqual(modelRefusedInstalled(['eufy_light_light'], { model: undefined, codec: 'camera', capabilities: [] }), []);
});
