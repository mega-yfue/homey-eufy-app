import { test } from 'vitest';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { CAPABILITY_TITLES, titleForCapability, titleOf } from '../lib/titles.js';

test('camelCase is split into title-cased words', () => {
  assert.equal(titleOf('nightVision'), 'Night Vision');
  assert.equal(titleOf('motionDetectionSensitivity'), 'Motion Detection Sensitivity');
  assert.equal(titleOf('volume'), 'Volume');
});

test('snake_case and spaces are split the same way', () => {
  assert.equal(titleOf('battery_level'), 'Battery Level');
  assert.equal(titleOf('battery level'), 'Battery Level');
});

test('a digit before a capital starts a new word', () => {
  assert.equal(titleOf('channel2Enabled'), 'Channel2 Enabled');
});

test('known initialisms are spelled as initialisms, whole words only', () => {
  assert.equal(titleOf('rssi'), 'RSSI');
  assert.equal(titleOf('wifiSignal'), 'WiFi Signal');
  assert.equal(titleOf('aiDetection'), 'AI Detection');
  assert.equal(titleOf('statusLed'), 'Status LED');
  assert.equal(titleOf('sdCapacity'), 'SD Capacity');
  assert.equal(titleOf('macAddress'), 'MAC Address');
  assert.equal(titleOf('aim'), 'Aim');
});

test('an override wins over the derived name', () => {
  assert.equal(titleForCapability('eufy_light_light', 'light'), 'Spotlight');
  assert.equal(titleForCapability('eufy_vacuum_clean_cleaningstrength', 'cleaningStrength'), 'Suction');
});

test('without an override the title is derived from the property', () => {
  assert.equal(titleForCapability('eufy_camera_nightvision', 'nightVision'), 'Night Vision');
});

test('every override names a generated capability, and that capability carries the override', () => {
  for (const [id, title] of Object.entries(CAPABILITY_TITLES)) {
    const file = `.homeycompose/capabilities/${id}.json`;
    assert.ok(existsSync(file), `${id} is not a generated capability — the override is dead`);
    const def = JSON.parse(readFileSync(file, 'utf8')) as { title: { en: string } };
    assert.equal(def.title.en, title, id);
  }
});
