import { test } from 'vitest';
import assert from 'node:assert/strict';
import { runGuarded } from '../lib/op-guard.js';

class Unsupported extends Error {}
const isUnsupported = (err: unknown) => err instanceof Unsupported;
const unsupportedError = () => new Error('unavailable');

test('a working operation runs and returns its result', async () => {
  const blocked = new Set<string>();
  let ran = 0;
  const out = await runGuarded({
    key: 'a.b',
    blocked,
    run: async () => (ran++, 'ok'),
    isUnsupported,
    unsupportedError,
  });
  assert.equal(out, 'ok');
  assert.equal(blocked.size, 0, 'a success blocks nothing');
});

test('an "unsupported" refusal is latched and never asked again', async () => {
  const blocked = new Set<string>();
  let calls = 0;
  const attempt = () =>
    runGuarded({
      key: 'camera.enabled',
      blocked,
      run: async () => {
        calls++;
        throw new Unsupported('nope');
      },
      isUnsupported,
      unsupportedError,
    });

  await assert.rejects(attempt(), /unavailable/);
  assert.ok(blocked.has('camera.enabled'));
  // Second time it fails fast WITHOUT running the operation.
  await assert.rejects(attempt(), /unavailable/);
  assert.equal(calls, 1, 'the device is asked exactly once');
});

test('an ordinary error propagates and is NOT latched', async () => {
  const blocked = new Set<string>();
  let calls = 0;
  const attempt = () =>
    runGuarded({
      key: 'x.y',
      blocked,
      run: async () => {
        calls++;
        throw new Error('a transient network blip');
      },
      isUnsupported,
      unsupportedError,
    });

  await assert.rejects(attempt(), /transient network blip/);
  assert.equal(blocked.size, 0, 'a normal failure is retryable');
  await assert.rejects(attempt(), /transient network blip/);
  assert.equal(calls, 2, 'a retryable op is asked again');
});
