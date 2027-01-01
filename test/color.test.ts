import { test } from 'vitest';
import assert from 'node:assert/strict';
import { colorWrite, hsvToRgb, lightWrite, temperatureWrite } from '../lib/color.js';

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

test('both axes arriving together are the colour that is sent', () => {
  // The picker's whole act: neither axis is completed from a capability, so neither can be stale.
  const held = { hue: 0, saturation: 1 };
  assert.deepEqual(colorWrite({ hue: 0.31, saturation: 1 }, held), hsvToRgb(0.31, 1));
});

test('an axis the user did not touch is completed from what the light holds', () => {
  assert.deepEqual(colorWrite({ saturation: 0.5 }, { hue: 0.31, saturation: 1 }), hsvToRgb(0.31, 0.5));
  assert.deepEqual(colorWrite({ hue: 0.6 }, { hue: 0.31, saturation: 0.4 }), hsvToRgb(0.6, 0.4));
});

test('a saturation-only write does not drag the hue back to red', () => {
  // The bug from the log, as it reached the light: picking green sent (36,255,0) and then, 11ms
  // later, (255,0,0) — a second call carrying only saturation, completing the hue from a capability
  // Homey had not committed yet. Whatever the sent axes say wins over the held ones.
  const green = colorWrite({ hue: 0.31, saturation: 1 }, { hue: 0, saturation: 1 });
  assert.deepEqual(green, { red: 36, green: 255, blue: 0 });
  assert.notDeepEqual(green, { red: 255, green: 0, blue: 0 });
});

test('a sent axis of zero is a value, not a missing one', () => {
  assert.deepEqual(colorWrite({ hue: 0, saturation: 1 }, { hue: 0.31, saturation: 1 }), hsvToRgb(0, 1));
  assert.deepEqual(colorWrite({ hue: 0.31, saturation: 0 }, { hue: 0.31, saturation: 1 }), hsvToRgb(0.31, 0));
});

test('an axis nothing has ever set falls back rather than throwing', () => {
  // A light that has never had a colour set reads both capabilities back as null.
  assert.deepEqual(colorWrite({ saturation: 1 }, { hue: null, saturation: null }), hsvToRgb(0, 1));
  assert.deepEqual(colorWrite({}, {}), hsvToRgb(0, 1), 'saturation falls back full, not to white');
});

test('a non-numeric axis is ignored instead of indexing the colour table with NaN', () => {
  assert.deepEqual(colorWrite({ hue: 'green' }, { hue: 0.31, saturation: 1 }), hsvToRgb(0.31, 1));
  assert.deepEqual(hsvToRgb(Number.NaN, 1), hsvToRgb(0, 1));
});

const whites = (warmWhite: number, coldWhite: number) => ({ red: 0, green: 0, blue: 0, warmWhite, coldWhite });

test('a temperature runs from cold to warm on the white channels alone', () => {
  assert.deepEqual(temperatureWrite(0), whites(0, 255));
  assert.deepEqual(temperatureWrite(1), whites(255, 0));
  assert.deepEqual(temperatureWrite(0.5), whites(128, 127));
  assert.deepEqual(temperatureWrite(7), whites(255, 0), 'out of range is clamped');
});

test('the mode decides between colour and temperature, and the axis that was sent where it is missing', () => {
  const held = { light_hue: 0.31, light_saturation: 1, light_temperature: 1, light_mode: 'color' };
  assert.deepEqual(lightWrite({ light_temperature: 0 }, held), { mode: 'temperature', color: whites(0, 255) });
  assert.deepEqual(lightWrite({ light_mode: 'temperature' }, held), { mode: 'temperature', color: whites(255, 0) });
  assert.deepEqual(lightWrite({ light_mode: 'color' }, held), { mode: 'color', color: hsvToRgb(0.31, 1) });
  // A light left in temperature mode still takes a colour from a Flow card that names no mode.
  assert.deepEqual(lightWrite({ light_hue: 0 }, { ...held, light_mode: 'temperature' }), { mode: 'color', color: hsvToRgb(0, 1) });
});

test('white on the colour wheel lights the white channels, and any colour does not', () => {
  assert.deepEqual(lightWrite({ light_hue: 0.3, light_saturation: 0, light_mode: 'color' }, {}), { mode: 'color', color: whites(255, 255) });
  assert.ok(!('warmWhite' in lightWrite({ light_hue: 0.3, light_saturation: 0.5 }, {}).color));
});
