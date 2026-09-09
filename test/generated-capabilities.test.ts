import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { STANDARD, TILE_HIDDEN, customIdFor } from '../lib/capability-map.js';

/** The generated ids of the toggles kept off the tile — button becomes `null` for these. */
const hiddenIds = new Set(
  [...TILE_HIDDEN].map((key) => {
    const [capability, property] = key.split('.');
    return customIdFor(capability, property);
  }),
);

const DIR = '.homeycompose/capabilities';
const files = readdirSync(DIR).filter((f) => f.endsWith('.json'));
const defs = Object.fromEntries(files.map((f) => [f.replace('.json', ''), JSON.parse(readFileSync(`${DIR}/${f}`, 'utf8'))]));

test('generated capabilities exist', () => {
  assert.ok(files.length > 0);
});

test('retiring a capability id is a pre-1.0 liberty', () => {
  // Homey validates a device's WHOLE capability array on every add and every remove, so an id the app
  // no longer defines fails all of them — including the removeCapability that would clear it. A device
  // carrying a retired id is stranded until the definition comes back.
  //
  // Below 1.0 the only paired devices are the maintainers' own, so when the SDK stops declaring a
  // property its definition is simply dropped and the device re-paired. From 1.0 there are users who
  // cannot be asked to re-pair, and a retired id has to keep a tombstone definition the generator
  // still emits. This assertion fails the moment the version crosses that line, so the mechanism gets
  // built rather than remembered.
  const { version } = JSON.parse(readFileSync('package.json', 'utf8')) as { version: string };
  assert.ok(
    Number(version.split('.')[0]) < 1,
    `version ${version} is 1.0 or later: a capability id the SDK stops declaring may no longer just ` +
      `disappear from .homeycompose/capabilities. Give tools/gen-capabilities.ts a retired-id list it ` +
      `keeps emitting definitions for, or every paired device still carrying one is stranded.`,
  );
});

test('no generated capability duplicates a standard mapping', () => {
  const standardIds = new Set(Object.values(STANDARD).map((s) => s.id));
  for (const id of Object.keys(defs)) {
    assert.ok(!standardIds.has(id), `${id} is both generated and standard-mapped`);
  }
});

test('no wire detail reaches a user-facing label', () => {
  // The SDK's property descriptions are protocol documentation — parameter ids, model codes,
  // verification notes. None of it belongs in a title a person reads.
  const forbidden = /verified|param|paramType|T8\d{3}|SET_PAYLOAD|CMD_|0x[0-9a-f]+|\bch\d\b/i;
  for (const [id, def] of Object.entries(defs)) {
    const text = JSON.stringify(def);
    assert.ok(!forbidden.test(text), `${id} leaks protocol detail: ${text.slice(0, 200)}`);
  }
});

test('every generated capability is well-formed for Homey', () => {
  for (const [id, def] of Object.entries(defs)) {
    assert.match(id, /^eufy_[a-z0-9_]+$/, `${id} is not a safe capability id`);
    assert.ok(['boolean', 'number', 'string', 'enum'].includes(def.type), `${id} has type ${def.type}`);
    assert.ok(def.title?.en, `${id} has no English title`);
    assert.equal(typeof def.getable, 'boolean');
    assert.equal(typeof def.setable, 'boolean');
  }
});

test('every generated enum declares its options', () => {
  for (const [id, def] of Object.entries(defs)) {
    if (def.type !== 'enum') continue;
    assert.ok(Array.isArray(def.values) && def.values.length, `${id} is an enum with no values`);
    for (const v of def.values) assert.ok(v.id !== undefined && v.title?.en, `${id} has a malformed option`);
  }
});

test('string capabilities are not logged to Insights', () => {
  for (const [id, def] of Object.entries(defs)) {
    if (def.type === 'string') assert.equal(def.insights, false, `${id} charts a string`);
  }
});

test('a writable boolean is a button, and still reports its state', () => {
  // Both forms hold state — Homey's own volume_mute is a getable, setable boolean button — so
  // choosing button over toggle costs no readback. Losing `getable` would. A tile-hidden toggle is
  // the exception: it keeps the capability (and its Flow cards) but shows no button, so `null`.
  const writableBooleans = Object.entries(defs).filter(([, d]) => d.type === 'boolean' && d.setable);
  assert.ok(writableBooleans.length > 0, 'no writable booleans generated');
  for (const [id, def] of writableBooleans) {
    const expected = hiddenIds.has(id) ? null : 'button';
    assert.equal(def.uiComponent, expected, `${id} should render as ${expected}`);
    assert.equal(def.getable, true, `${id} must still report its state`);
  }
});

test('a read-only boolean stays a sensor — there is nothing to press', () => {
  for (const [id, def] of Object.entries(defs)) {
    if (def.type !== 'boolean' || def.setable) continue;
    assert.equal(def.uiComponent, 'sensor', `${id} is read-only and should be a sensor`);
  }
});
