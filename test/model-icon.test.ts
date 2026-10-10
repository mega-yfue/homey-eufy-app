import { test } from 'vitest';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { hasModelIcon, modelsWithIcons, refreshStagedIcons, stageModelIcon, STAGED_DIR } from '../lib/model-icon.js';

const into = () => mkdtempSync(join(tmpdir(), 'eufy-icons-'));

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
  assert.equal(stageModelIcon('T0000', into()), null);
  assert.equal(stageModelIcon(null, into()), null);
});

test('staging puts the artwork where the pairing entry says it is', () => {
  const dir = into();
  try {
    const [model] = modelsWithIcons();
    const path = stageModelIcon(model, dir);
    assert.equal(path, join(dir, `${model}.svg`));
    assert.ok(existsSync(path), 'the path handed to Homey does not exist');
    assert.equal(readFileSync(path, 'utf8'), readFileSync(join('assets/icons', `${model}.svg`), 'utf8'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('staging twice copies once and answers the same path', () => {
  const dir = into();
  try {
    const [model] = modelsWithIcons();
    const first = stageModelIcon(model, dir);
    const stamp = statSync(first).mtimeMs;
    const second = stageModelIcon(model, dir);
    assert.equal(second, first);
    assert.equal(statSync(second).mtimeMs, stamp, 'a staged icon was re-copied for no reason');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a staging directory that cannot be written answers null rather than throwing', () => {
  // A path under a regular file can never be created — the shape of a host that refuses the copy.
  const dir = into();
  try {
    const [model] = modelsWithIcons();
    stageModelIcon(model, dir);
    assert.equal(stageModelIcon(model, join(dir, `${model}.svg`, 'nested')), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the default staging directory is the one place an app may write', () => {
  assert.ok(STAGED_DIR.startsWith('/userdata/'), 'a Homey app can only write under /userdata');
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
  const dir = into();
  try {
    assert.equal(stageModelIcon(serialOf('T8113'), dir), stageModelIcon('T8113', dir));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the staged file is named for the drawing, so no serial is ever written to disk', () => {
  const dir = into();
  try {
    const path = stageModelIcon(serialOf('T8113'), dir);
    assert.equal(path, join(dir, 'T8113.svg'));
    assert.deepEqual(readdirSync(dir), ['T8113.svg']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an exact model code never resolves to a shorter code it happens to start with', () => {
  // Exact match runs before any prefix match, so this holds however the tree grows.
  for (const model of modelsWithIcons()) {
    const dir = into();
    try {
      assert.equal(stageModelIcon(model, dir), join(dir, `${model}.svg`), `${model} resolved elsewhere`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('only a serial-shaped identifier is matched by its prefix', () => {
  // A short tail is a model code this app does not ship, not a unit of one it does.
  assert.equal(hasModelIcon('T8113N'), false);
  assert.equal(hasModelIcon('T8113-XL'), false, 'punctuation means a model code, not a serial');
  assert.equal(hasModelIcon('T'), false);
});

test('a device icon is its own model or its driver, with nothing invented in between', () => {
  // The tier that used to sit between them read a unit's CAPABILITIES and picked a glyph for the shape
  // they suggested. T8113 is why it is gone: it has artwork of its own, it reports `light`, and it was
  // being drawn as a generic spotlight. A picture that is nearly right about a device is worse than the
  // driver's own, which is honestly generic.
  assert.ok(hasModelIcon('T8113'), 'T8113 should be drawn as itself');
  // No per-tile glyph folders. A driver ships `assets/icon.svg` and nothing else to choose between, so
  // an unknown model can only fall through to it.
  for (const driver of readdirSync('drivers')) {
    const glyphs = join('drivers', driver, 'assets', 'icons');
    assert.ok(!existsSync(glyphs), `${glyphs} is back; a device's fallback is its driver's own icon`);
    assert.ok(existsSync(join('drivers', driver, 'assets', 'icon.svg')), `${driver} has no icon.svg to fall back to`);
  }
});

test('an unknown model stages nothing, so its entry carries no icon', () => {
  // The second tier is an OMITTED field, not a path: `stageModelIcon` answering null is what makes
  // Homey draw the driver's icon. A path to a missing file would be a device with no icon at all.
  const dir = into();
  try {
    assert.equal(stageModelIcon('T0000', dir), null);
    assert.equal(stageModelIcon(undefined, dir), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a record with no model is drawn from its serial', () => {
  // `device_model` is passed through from the cloud, and a record carrying it empty leaves
  // `manifest.model` undefined — which used to cost the device its artwork even though the drawing
  // was in the bundle. A eufy serial begins with the model code, so it answers the same question.
  const dir = into();
  try {
    assert.equal(stageModelIcon(undefined, dir), null, 'no model is still no answer on its own');
    assert.equal(stageModelIcon(serialOf('T8140'), dir), stageModelIcon('T8140', dir));
    // And it stays honest: a serial for a model this app does not draw stages nothing.
    assert.equal(stageModelIcon(serialOf('T0000'), dir), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a staged drawing of the same size but different bytes is re-copied', () => {
  const dir = into();
  try {
    const [model] = modelsWithIcons();
    const path = stageModelIcon(model, dir);
    const bundled = readFileSync(join('assets/icons', `${model}.svg`), 'utf8');
    writeFileSync(path, bundled.replace(/</, '>'));
    stageModelIcon(model, dir);
    assert.equal(readFileSync(path, 'utf8'), bundled);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('refreshing brings stale staged drawings in line and leaves everything else alone', () => {
  const dir = into();
  try {
    const [stale, fresh] = modelsWithIcons();
    const stalePath = stageModelIcon(stale, dir);
    const freshPath = stageModelIcon(fresh, dir);
    writeFileSync(stalePath, '<svg viewBox="0 0 1 1"></svg>');
    writeFileSync(join(dir, 'T0000.svg'), 'not ours');
    assert.deepEqual(refreshStagedIcons(dir), [stalePath]);
    assert.equal(readFileSync(stalePath, 'utf8'), readFileSync(join('assets/icons', `${stale}.svg`), 'utf8'));
    assert.ok(existsSync(freshPath));
    assert.equal(readFileSync(join(dir, 'T0000.svg'), 'utf8'), 'not ours');
    assert.deepEqual(refreshStagedIcons(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('refreshing a directory that does not exist answers empty rather than throwing', () => {
  assert.deepEqual(refreshStagedIcons(join(tmpdir(), 'eufy-icons-missing-0')), []);
});
