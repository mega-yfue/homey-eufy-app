import { test } from 'vitest';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { CAPABILITY_MODULES } from '@mega-yfue/eufy-sdk';
import { capabilitiesFor, isWithheld, type Detail } from '../lib/capability-map.js';
import { TILE_CAPABILITIES, tileFor } from '../lib/routing.js';

/** A Smart Display reporting everything the SDK models for it. */
function displayCapabilities(): string[] {
  const details: Detail[] = [...TILE_CAPABILITIES.display].map((cap) => ({
    capability: cap,
    reads: (CAPABILITY_MODULES[cap as never]?.properties ?? []).map((p) => ({
      property: p.name,
      type: p.type,
      writable: Boolean(p.writable),
    })),
  }));
  return capabilitiesFor({ details } as never, 'display').capabilities;
}

test("a display's charge is Homey's own battery capability, not a bespoke one", () => {
  // The SDK reports it on `display` rather than on `battery`, because a Smart Display's charge is param
  // 8001 in its own id space and a camera's is 1101 in the security space — two wires that mean the same
  // thing. From Homey's side that distinction does not exist, and `measure_battery` is what draws the
  // battery indicator and keeps Insights history.
  const caps = displayCapabilities();
  assert.ok(caps.includes('measure_battery'), 'a display should report its charge as measure_battery');
  assert.ok(!caps.includes('eufy_display_battery'), 'the charge must not also appear as a bespoke read');
  // And the derived low-battery alarm comes with it, as it does on every other battery device.
  assert.ok(caps.includes('alarm_battery'));
});

test('the identity strings that repeat the tile are kept off it', () => {
  // Homey already shows the device's name in the header, and the model came off the pairing record into
  // the store. Two text rows restating the title is not a reading anyone wants.
  for (const property of ['modelName', 'modelCode']) {
    assert.ok(isWithheld('display', property), `display.${property} should be withheld`);
  }
  const caps = displayCapabilities();
  assert.ok(!caps.includes('eufy_display_modelname'));
  assert.ok(!caps.includes('eufy_display_modelcode'));
});

test('the reported version is kept, because nothing else on this device answers for it', () => {
  // Deliberately NOT withheld: a firmware readout is the one identity field someone looks for, and this
  // display's cloud record carries no `main_sw_version`, so `info.firmwareVersion` is empty on it.
  assert.ok(displayCapabilities().includes('eufy_display_softwareversion'));
  // Its label does not promise more than the SDK claims — that id's provenance is `guessed`.
  const def = JSON.parse(readFileSync('.homeycompose/capabilities/eufy_display_softwareversion.json', 'utf8')) as {
    title: { en: string };
    setable: boolean;
  };
  assert.equal(def.title.en, 'Reported version');
  assert.equal(def.setable, false, 'nothing on a display is writable — no display write is captured');
});

test('nothing on the display tile is writable', () => {
  // No capture pins a display write, and an AIoT write is fire-and-forget: a wrong frame to a device that
  // acknowledges nothing looks exactly like success. So the tile is a readout, and that is the honest
  // surface until a capture arrives.
  const details: Detail[] = [...TILE_CAPABILITIES.display].map((cap) => ({
    capability: cap,
    reads: (CAPABILITY_MODULES[cap as never]?.properties ?? []).map((p) => ({
      property: p.name,
      type: p.type,
      writable: Boolean(p.writable),
    })),
  }));
  const { bindings } = capabilitiesFor({ details } as never, 'display');
  for (const [id, binding] of bindings) {
    assert.ok(!binding.writable, `${id} is writable on a device that accepts no writes`);
  }
});

test('the driver exists on disk with the artwork Homey needs', () => {
  assert.equal(tileFor({ codec: 'display', capabilities: ['display'] }, undefined), 'display');
  for (const file of ['driver.compose.json', 'driver.ts', 'device.ts', 'assets/icon.svg']) {
    assert.ok(existsSync(`drivers/display/${file}`), `drivers/display/${file} is missing`);
  }
  // Not photographed: there is no product render for a T87A0, so the images are its glyph on white.
  for (const size of ['small', 'large']) {
    assert.ok(existsSync(`drivers/display/assets/images/${size}.png`));
  }
  // A display has no Flow card of its own, and that is correct rather than an omission: `measure_battery`
  // brings Homey's own cards, and the version string is the one shape deliberately left uncarded.
  assert.ok(!existsSync('drivers/display/driver.flow.compose.json'));
});
