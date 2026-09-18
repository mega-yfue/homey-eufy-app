import { test } from 'vitest';
import assert from 'node:assert/strict';
import { accepts, acceptedIds, chosenValue, narrowedOptions, valueChoices } from '../lib/value-domain.js';

/** The six levels the suction scale names, as a value card carries them. */
const SUCTION = [
  { id: '0', label: 'Quiet' },
  { id: '1', label: 'Standard' },
  { id: '2', label: 'Turbo' },
  { id: '3', label: 'Max' },
  { id: '4', label: 'BoostIQ' },
  { id: '5', label: 'MaxPro' },
];

test('a robot is offered only the levels its own catalog names', () => {
  // The bug this fixes: an X10 Omni's data-point catalog lists four levels and the card offered six,
  // so two of its options were writes the robot would not honour.
  const rows = valueChoices(SUCTION, [0, 1, 2, 3], '');
  assert.deepEqual(rows, [
    { id: '0', name: 'Quiet' },
    { id: '1', name: 'Standard' },
    { id: '2', name: 'Turbo' },
    { id: '3', name: 'Max' },
  ]);
});

test('a robot that names no range keeps the whole scale', () => {
  // No catalog entry for the data point is not "this robot accepts nothing" — it is the SDK having
  // nothing to say, and the answer has to be the domain the dropdown used to show.
  for (const nothing of [undefined, null, []]) {
    assert.equal(valueChoices(SUCTION, nothing, '').length, SUCTION.length);
    assert.equal(acceptedIds(nothing), undefined);
    assert.equal(accepts(nothing, '5'), true);
  }
});

test('levels are matched on the ids the capability holds, whatever their wire type', () => {
  // The SDK names the range as numbers and a card's option ids are strings, because an enum
  // capability's values are JSON keys. Comparing them unconverted offered nothing at all.
  assert.deepEqual(
    valueChoices(SUCTION, ['1', 3], '').map((r) => r.id),
    ['1', '3'],
  );
  assert.equal(accepts([0, 1, 2, 3], '3'), true);
  assert.equal(accepts([0, 1, 2, 3], 4), false);
});

test('a label can be supplied, so a picked row reads in the language Homey is set to', () => {
  const rows = valueChoices(SUCTION, [0, 1], '', (option) => `${option.label}!`);
  assert.deepEqual(rows.map((r) => r.name), ['Quiet!', 'Standard!']);
});

test('typing filters the offered rows by what they read as', () => {
  assert.deepEqual(valueChoices(SUCTION, undefined, ' max ').map((r) => r.id), ['3', '5']);
  assert.deepEqual(valueChoices(SUCTION, undefined, 'quiet').map((r) => r.id), ['0']);
  assert.deepEqual(valueChoices(SUCTION, undefined, 'zzz'), []);
});

test('a chosen row and a bare id are the same answer', () => {
  // A Flow built before the card became an autocomplete holds the id itself; Homey hands an
  // autocomplete's answer over as the whole row. Both have to keep working.
  assert.equal(chosenValue({ id: '3', name: 'Max' }), '3');
  assert.equal(chosenValue('3'), '3');
  assert.equal(chosenValue(3), 3);
  assert.equal(chosenValue(undefined), undefined);
});

test('a range that is not a list of scalars widens the card rather than emptying it', () => {
  // Defensive: the SDK states the range, and a shape this app did not expect must not leave a person
  // with a picker offering nothing.
  assert.equal(acceptedIds('3'), undefined);
  assert.equal(acceptedIds([{ id: 3 }]), undefined);
  assert.equal(valueChoices(SUCTION, [{ id: 3 }], '').length, SUCTION.length);
});

// ── the tile's own picker (`setCapabilityOptions`) ──

/** The capability's domain as the manifest declares it, translations and all. */
const OPTIONS = SUCTION.map((o) => ({ id: o.id, title: { en: o.label, nl: `${o.label}-nl` } }));

test('the picker is narrowed to the levels the robot offers, with its translations intact', () => {
  const values = narrowedOptions(OPTIONS, [0, 1, 2, 3], new Set(['2']));
  assert.deepEqual(values?.map((v) => v.id), ['0', '1', '2', '3']);
  assert.deepEqual(values?.[0]?.title, { en: 'Quiet', nl: 'Quiet-nl' }, 'the manifest entry is carried over whole');
});

test('a level the robot has reported stays in the picker, whatever its catalog says', () => {
  // Homey REJECTS a capability value outside the installed domain, and a robot boosting on carpet
  // reports BoostIQ while its catalog names four levels. Narrowing that row away would leave the
  // reading unpublishable and the tile stuck on a stale level.
  const values = narrowedOptions(OPTIONS, [0, 1, 2, 3], new Set(['4']));
  assert.deepEqual(values?.map((v) => v.id), ['0', '1', '2', '3', '4']);
});

test('nothing is installed where there is nothing to narrow', () => {
  // A round trip that changes nothing, for a control documented as expensive to set.
  assert.equal(narrowedOptions(OPTIONS, undefined, new Set(['2'])), undefined, 'the robot named no range');
  assert.equal(narrowedOptions(OPTIONS, [0, 1, 2, 3, 4, 5], new Set(['2'])), undefined, 'it offers the whole scale');
  assert.equal(narrowedOptions([], [0, 1], new Set()), undefined, 'the manifest declares no domain');
});

test('a narrowing that would empty the picker leaves the declared domain alone', () => {
  // Defensive: a catalog naming only values this app's scale does not have must not leave a device
  // with a picker it cannot hold anything in.
  assert.equal(narrowedOptions(OPTIONS, [97, 98], new Set()), undefined);
});
