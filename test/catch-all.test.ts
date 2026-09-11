import { test } from 'vitest';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { glyphVariant, variantsFor } from '../lib/device-icon.js';
import { stageTileGlyph } from '../lib/model-icon.js';
import { CATCH_ALL, DRIVER_TILES, TILES } from '../lib/routing.js';

const dev = (capabilities = []) => ({ has: (c) => capabilities.includes(c) });

/** The generated Flow cards a driver ships, flattened to `{ id, kind }`. */
function cardsOf(driver) {
  const file = `drivers/${driver}/driver.flow.compose.json`;
  if (!existsSync(file)) return [];
  const json = JSON.parse(readFileSync(file, 'utf8'));
  return ['triggers', 'conditions', 'actions'].flatMap((kind) =>
    (json[kind] ?? []).map((card) => ({ id: card.id, kind })),
  );
}

test('no two drivers ship the same Flow card id', () => {
  // Homey requires card ids unique across the WHOLE app, and a tenth driver holding the union of the
  // other nine is exactly where a shared id would slip in — a client action declared for two tiles
  // under one id would install into both compose files and fail validation.
  const seen = new Map();
  for (const driver of DRIVER_TILES) {
    for (const { id, kind } of cardsOf(driver)) {
      const prior = seen.get(id);
      assert.equal(prior, undefined, `${id} is shipped by both ${prior} and ${driver}/${kind}`);
      seen.set(id, `${driver}/${kind}`);
    }
  }
});

/** A driver's cards with its own `eufy_<driver>_` namespace taken off, so two drivers compare. */
const cardsWithoutNamespace = (driver) =>
  new Set(cardsOf(driver).map((c) => `${c.kind}:${c.id.slice(`eufy_${driver}_`.length)}`));

test('the catch-all offers every card its categories do', () => {
  // The promise of pairing through the catch-all is that nothing is given up but the narrower device
  // picker. A card a category tile has and this one does not is a Flow that cannot be written for a
  // device paired here.
  const mine = cardsWithoutNamespace(CATCH_ALL);
  for (const tile of TILES) {
    for (const card of cardsWithoutNamespace(tile)) {
      assert.ok(mine.has(card), `the catch-all is missing ${tile}'s ${card}`);
    }
  }
});

test('the catch-all ships no Flow card that no category can explain', () => {
  // The other direction: its surface is the union and nothing more, so a card here always stands for
  // a real control on some kind of eufy device.
  const theirs = new Set(TILES.flatMap((tile) => [...cardsWithoutNamespace(tile)]));
  for (const card of cardsWithoutNamespace(CATCH_ALL)) assert.ok(theirs.has(card), `the catch-all invents ${card}`);
});

test('every glyph the catch-all can need is stageable, and lands under a name of its own', () => {
  // It ships no copy of the nine tiles' glyphs; it stages the category's own file through /userdata.
  // The staged name carries the tile because the variant names collide on purpose — a camera's
  // `battery` and a doorbell's are different drawings.
  const into = mkdtempSync(join(tmpdir(), 'glyph-'));
  try {
    const staged = new Set();
    for (const tile of TILES) {
      for (const variant of variantsFor(tile)) {
        const path = stageTileGlyph(tile, variant, into);
        assert.ok(path, `${tile}/${variant} could not be staged`);
        assert.ok(existsSync(path), `${path} was reported staged but is not there`);
        assert.equal(
          readFileSync(path, 'utf8'),
          readFileSync(`drivers/${tile}/assets/icons/${variant}.svg`, 'utf8'),
          `${tile}/${variant} staged something other than its own artwork`,
        );
        assert.ok(!staged.has(path), `${path} collides with another tile's glyph of the same name`);
        staged.add(path);
      }
    }
    assert.equal(readdirSync(into).length, staged.size);
  } finally {
    rmSync(into, { recursive: true, force: true });
  }
});

test('staging answers null rather than throwing when there is no such glyph', () => {
  // A device with no icon is drawn with the driver's own; a pair session that threw would offer none
  // of the account's devices at all.
  const into = mkdtempSync(join(tmpdir(), 'glyph-'));
  try {
    assert.equal(stageTileGlyph('camera', 'nothing-like-this', into), null);
    assert.equal(stageTileGlyph('no-such-tile', 'wired', into), null);
  } finally {
    rmSync(into, { recursive: true, force: true });
  }
});

test('the glyph a catch-all entry stages is the one its category tile would have drawn', () => {
  // Same rules, same order: pairing a leak sensor through the catch-all draws the drop, not a
  // generic sensor, and a pan-tilt camera still beats its own spotlight.
  assert.equal(glyphVariant('sensor', dev(['leak'])), 'leak');
  assert.equal(glyphVariant('camera', dev(['camera', 'ptz', 'light'])), 'pan-tilt');
  assert.equal(glyphVariant('station', dev(['siren'])), 'chime');
  assert.equal(glyphVariant('lock', dev([])), 'lock');
});

test('the catch-all ships the same pair flow as the nine, and a Homey class it can hold', () => {
  const app = JSON.parse(readFileSync('app.json', 'utf8'));
  const driver = app.drivers.find((d) => d.id === CATCH_ALL);
  assert.ok(driver, 'the catch-all is not in the composed manifest');
  // `other` is the honest static answer: every device here is given its real class at runtime by
  // `setClass()`, and a driver-wide `camera` or `lock` would be wrong for most of them.
  assert.equal(driver.class, 'other');
  assert.deepEqual(driver.pair.map((v) => v.id), app.drivers.find((d) => d.id === 'camera').pair.map((v) => v.id));
});
