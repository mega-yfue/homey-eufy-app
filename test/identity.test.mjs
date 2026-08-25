import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openudid } from '../lib/identity.js';

/** Minimal stand-in for `this.homey.settings`. */
function settings(initial = {}) {
  const store = { ...initial };
  return { get: (k) => store[k], set: (k, v) => { store[k] = v; }, all: () => store };
}

test('an id is generated on first use and persisted', () => {
  const s = settings();
  const id = openudid(s);
  assert.match(id, /^[0-9a-f]{32}$/);
  assert.equal(s.get('openudid'), id);
});

test('the id is stable across calls — the auth token is bound to it', () => {
  const s = settings();
  assert.equal(openudid(s), openudid(s));
});

test('two installs get different identities, which is the whole point', () => {
  assert.notEqual(openudid(settings()), openudid(settings()));
});

test('a corrupted stored id is replaced rather than used', () => {
  for (const bad of ['', 'not-hex', 'ABCDEF', 42, null, 'a'.repeat(31)]) {
    const s = settings({ openudid: bad });
    assert.match(openudid(s), /^[0-9a-f]{32}$/);
  }
});
