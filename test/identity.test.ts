import { test } from 'vitest';
import assert from 'node:assert/strict';
import { DEFAULT_DEVICE_NAME, openudid, trustedDeviceName } from '../lib/identity.js';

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

test('the trusted-device name defaults to Homey, so the account shows a name it recognises', () => {
  assert.equal(trustedDeviceName(settings()), DEFAULT_DEVICE_NAME);
  assert.equal(trustedDeviceName(settings({ trustedDeviceName: '  ' })), DEFAULT_DEVICE_NAME, 'blank falls back');
  assert.equal(trustedDeviceName(settings({ trustedDeviceName: 42 })), DEFAULT_DEVICE_NAME, 'non-string falls back');
});

test('a pinned trusted-device name is used and trimmed', () => {
  assert.equal(trustedDeviceName(settings({ trustedDeviceName: 'Homey Attic' })), 'Homey Attic');
  assert.equal(trustedDeviceName(settings({ trustedDeviceName: '  Homey Attic  ' })), 'Homey Attic');
});
