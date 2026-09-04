import { test } from 'vitest';
import assert from 'node:assert/strict';
import { hsvToRgb } from '../lib/color.js';

test('the primaries convert to full RGB channels', () => {
  assert.deepEqual(hsvToRgb(0, 1), { red: 255, green: 0, blue: 0 }, 'red');
  assert.deepEqual(hsvToRgb(1 / 3, 1), { red: 0, green: 255, blue: 0 }, 'green');
  assert.deepEqual(hsvToRgb(2 / 3, 1), { red: 0, green: 0, blue: 255 }, 'blue');
});

test('zero saturation is white, whatever the hue', () => {
  assert.deepEqual(hsvToRgb(0.42, 0), { red: 255, green: 255, blue: 255 });
});

test('value defaults to full, so hue/saturation set colour without dimming', () => {
  assert.deepEqual(hsvToRgb(0, 1), hsvToRgb(0, 1, 1));
  assert.deepEqual(hsvToRgb(0, 1, 0), { red: 0, green: 0, blue: 0 }, 'explicit zero value is black');
});

test('hue wraps, so 1.0 is the same colour as 0.0', () => {
  assert.deepEqual(hsvToRgb(1, 1), hsvToRgb(0, 1));
});

test('channels are always integers in 0..255', () => {
  for (let h = 0; h < 1; h += 0.017) {
    const { red, green, blue } = hsvToRgb(h, 0.6, 0.8);
    for (const c of [red, green, blue]) {
      assert.ok(Number.isInteger(c) && c >= 0 && c <= 255, `${c} out of range at hue ${h}`);
    }
  }
});
