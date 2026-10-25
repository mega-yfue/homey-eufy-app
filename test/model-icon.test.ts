import { test } from 'vitest';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { hasModelIcon, modelIconPath, modelIconTiles, modelsWithIcons, MODELS_DIR } from '../lib/model-icon.js';
import { TILES } from '../lib/routing.js';

test('the artwork tree is what the module reports', () => {
  const onDisk = readdirSync('assets/icons')
    .filter((f) => f.endsWith('.svg'))
    .map((f) => f.slice(0, -4).toUpperCase())
    .sort();
  assert.deepEqual(modelsWithIcons(), onDisk);
  assert.ok(onDisk.length > 0, 'assets/icons ships no artwork at all');
});

test('every shipped file is a parseable, non-empty SVG', () => {
  for (const file of readdirSync('assets/icons')) {
    if (!file.endsWith('.svg')) continue;
    const svg = readFileSync(join('assets/icons', file), 'utf8');
    assert.ok(svg.includes('<svg'), `${file} has no <svg> root`);
    assert.ok(svg.includes('viewBox'), `${file} has no viewBox, so it cannot scale`);
    assert.ok(svg.trimEnd().endsWith('</svg>'), `${file} is truncated`);
  }
});

test('a model is recognised however its code is cased or padded', () => {
  const [first] = modelsWithIcons();
  assert.ok(first, 'no artwork to test with');
  assert.ok(hasModelIcon(first));
  assert.ok(hasModelIcon(first.toLowerCase()));
  assert.ok(hasModelIcon(` ${first} `));
});

test('a model with no artwork is not claimed', () => {
  assert.equal(hasModelIcon('T0000'), false);
  assert.equal(hasModelIcon(null), false);
  assert.equal(hasModelIcon(undefined), false);
  assert.equal(hasModelIcon(''), false);
  assert.equal(modelIconPath('T0000', 'camera'), null);
  assert.equal(modelIconPath(null, 'camera'), null);
});

test('the path a pairing entry carries names a file inside that driver\'s assets', () => {
  // Homey resolves an entry's `icon` relative to `/drivers/<driver_id>/assets/`, and the bundle is
  // all there is: Homey Cloud has no `/userdata` to stage a copy into.
  for (const tile of TILES) {
    for (const model of modelsWithIcons()) {
      const path = modelIconPath(model, tile);
      if (path === null) continue;
      assert.ok(path.startsWith(`/${MODELS_DIR}/`), `${tile}: ${path} is outside the driver's models folder`);
      const file = join('drivers', tile, 'assets', path);
      assert.equal(readFileSync(file, 'utf8'), readFileSync(join('assets/icons', path.slice(MODELS_DIR.length + 2)), 'utf8'));
    }
  }
});

test('every drawing reaches each tile its model can be paired under', () => {
  for (const model of modelsWithIcons()) {
    const tiles = modelIconTiles(model);
    assert.ok(tiles.length > 0, `${model} reaches no tile, so it can never be drawn`);
    for (const tile of tiles) assert.ok(modelIconPath(model, tile), `${model} is not in ${tile}'s models folder`);
  }
});

test('a camera drawing reaches the camera and doorbell tiles and no other', () => {
  assert.ok(hasModelIcon('T8113'), 'T8113 has no artwork — pick another camera for this test');
  assert.deepEqual(modelIconTiles('T8113').sort(), ['camera', 'doorbell']);
});

test('a path is only answered for a copy that is in the bundle', () => {
  // A path to a missing file draws a device with no icon at all; null draws the driver's own.
  const drivers = mkdtempSync(join(tmpdir(), 'eufy-drivers-'));
  try {
    const [model] = modelsWithIcons();
    assert.equal(modelIconPath(model, 'camera', drivers), null);
    mkdirSync(join(drivers, 'camera', 'assets', MODELS_DIR), { recursive: true });
    writeFileSync(join(drivers, 'camera', 'assets', MODELS_DIR, `${model}.svg`), '<svg viewBox="0 0 1 1"></svg>');
    assert.equal(modelIconPath(model, 'camera', drivers), `/${MODELS_DIR}/${model}.svg`);
    assert.equal(modelIconPath(model, 'lock', drivers), null);
  } finally {
    rmSync(drivers, { recursive: true, force: true });
  }
});

/**
 * A synthetic serial: a real model code plus a zeroed unit suffix of the right shape and length.
 * Never a real one — a device's serial is PII, and the P2P id derived from it is key material.
 */
const serialOf = (model) => `${model}N00000000AA`;

test('a serial resolves to the artwork of the model it starts with', () => {
  // The SDK hands `model` the cloud's `device_model` verbatim, and for some units that is the whole
  // serial rather than the T-code the manifest documents.
  assert.ok(hasModelIcon('T8113'), 'T8113 has no artwork — pick another model for this test');
  assert.ok(hasModelIcon(serialOf('T8113')));
  assert.equal(modelIconPath(serialOf('T8113'), 'camera'), modelIconPath('T8113', 'camera'));
  assert.equal(modelIconPath(serialOf('T8113'), 'camera'), `/${MODELS_DIR}/T8113.svg`);
});

test('an exact model code never resolves to a shorter code it happens to start with', () => {
  // Exact match runs before any prefix match, so this holds however the tree grows.
  for (const model of modelsWithIcons()) {
    const [tile] = modelIconTiles(model);
    assert.equal(modelIconPath(model, tile), `/${MODELS_DIR}/${model}.svg`, `${model} resolved elsewhere`);
  }
});

test('a hardware variant is drawn as its base model', () => {
  // The vendor reports a variant as the base code plus a letter or two; it is the same product.
  assert.ok(hasModelIcon('T8410'), 'T8410 has no artwork — pick another model for this test');
  assert.ok(!modelsWithIcons().includes('T8410C'), 'T8410C has artwork of its own — pick another variant');
  assert.equal(modelIconPath('T8410C', 'camera'), `/${MODELS_DIR}/T8410.svg`);
  assert.equal(modelIconPath('t8410c', 'camera'), `/${MODELS_DIR}/T8410.svg`);
  assert.equal(modelIconPath('T8410XY', 'camera'), `/${MODELS_DIR}/T8410.svg`);
});

test('only a variant suffix or a serial tail is matched by its prefix', () => {
  // A digit continues the model number, and a longer tail that is not a serial is another product.
  assert.equal(hasModelIcon('T81131'), false, 'a digit makes a different model code');
  assert.equal(hasModelIcon('T8113XYZ'), false, 'three letters are not a variant suffix');
  assert.equal(hasModelIcon('T8113-XL'), false, 'punctuation means a model code, not a serial');
  assert.equal(hasModelIcon('T'), false);
});

test('a device icon is its own model or its driver, with nothing invented in between', () => {
  // The tier that used to sit between them read a unit's CAPABILITIES and picked a glyph for the shape
  // they suggested. T8113 is why it is gone: it has artwork of its own, it reports `light`, and it was
  // being drawn as a generic spotlight. A picture that is nearly right about a device is worse than the
  // driver's own, which is honestly generic.
  assert.ok(hasModelIcon('T8113'), 'T8113 should be drawn as itself');
  // No per-tile glyph folders. A driver ships `assets/icon.svg` and its copies of the model artwork,
  // nothing else to choose between, so an unknown model can only fall through to it.
  for (const driver of readdirSync('drivers')) {
    const glyphs = join('drivers', driver, 'assets', 'icons');
    assert.ok(!existsSync(glyphs), `${glyphs} is back; a device's fallback is its driver's own icon`);
    assert.ok(existsSync(join('drivers', driver, 'assets', 'icon.svg')), `${driver} has no icon.svg to fall back to`);
  }
});

test('a record with no model is drawn from its serial', () => {
  // `device_model` is passed through from the cloud, and a record carrying it empty leaves
  // `manifest.model` undefined — which used to cost the device its artwork even though the drawing
  // was in the bundle. A eufy serial begins with the model code, so it answers the same question.
  assert.equal(modelIconPath(undefined, 'camera'), null, 'no model is still no answer on its own');
  assert.equal(modelIconPath(serialOf('T8140'), 'camera'), modelIconPath('T8140', 'camera'));
  // And it stays honest: a serial for a model this app does not draw answers no path.
  assert.equal(modelIconPath(serialOf('T0000'), 'camera'), null);
});
