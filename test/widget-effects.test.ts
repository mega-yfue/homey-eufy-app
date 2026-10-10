import { test } from 'vitest';
import assert from 'node:assert/strict';
import { favouriteEffectChoices } from '../lib/widget.js';

const gallery = [
  { lightId: 10450, name: 'Rainbow', buildable: true, colors: '#FF0000,#00FF00' },
  { lightId: 10012, name: '', buildable: true },
  { lightId: 10451, name: 'rainbow ', buildable: true },
  { lightId: 10044, name: 'Aurora', buildable: true },
  { lightId: 10077, name: 'Party', buildable: false },
  { lightId: 10088, buildable: true },
];

test('the favourites picker offers each name once, and nothing but the name', () => {
  assert.deepEqual(favouriteEffectChoices(gallery, ''), [
    { id: '10450', name: 'Rainbow' },
    { id: '10044', name: 'Aurora' },
  ]);
});

test('the favourites picker matches on the name, never on the id', () => {
  assert.deepEqual(favouriteEffectChoices(gallery, 'aur'), [{ id: '10044', name: 'Aurora' }]);
  assert.deepEqual(favouriteEffectChoices(gallery, '10044'), []);
});

test('no row text carries a digit or a colour code', () => {
  for (const row of favouriteEffectChoices(gallery, '')) {
    assert.deepEqual(Object.keys(row), ['id', 'name']);
    assert.doesNotMatch(row.name, /\d|#/);
  }
});
