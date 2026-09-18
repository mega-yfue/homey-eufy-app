import { test } from 'vitest';
import assert from 'node:assert/strict';
import { ReadyGate } from '../lib/ready-gate.js';
import type { TimeoutClock } from '../lib/with-timeout.js';

/** A clock the test fires by hand, so a timeout costs no wall time. */
function fakeClock() {
  const timers = new Map<number, () => void>();
  let id = 0;
  const clock: TimeoutClock = {
    setTimeout: (fn) => {
      const handle = ++id;
      timers.set(handle, fn);
      return handle;
    },
    clearTimeout: (handle) => void timers.delete(handle as number),
  };
  return { clock, fire: () => [...timers.values()].forEach((fn) => fn()), pending: () => timers.size };
}

test('a waiter arriving before the release is let through by it', async () => {
  // The whole point: a device initialised while the login is still in flight holds here instead of
  // reading a client that is not there yet and giving up.
  const { clock, pending } = fakeClock();
  const gate = new ReadyGate<string>();
  const waiting = gate.wait(1000, clock);
  assert.equal(gate.isOpen, false);
  gate.release('client');
  assert.equal(await waiting, 'client');
  assert.equal(pending(), 0, 'the timer outlived the release');
});

test('a waiter arriving after the release does not wait at all', async () => {
  const { clock, pending } = fakeClock();
  const gate = new ReadyGate<string>();
  gate.release('client');
  assert.equal(await gate.wait(1000, clock), 'client');
  assert.equal(pending(), 0, 'an open gate armed a timer');
});

test('every waiter is let through by one release', async () => {
  const { clock } = fakeClock();
  const gate = new ReadyGate<string>();
  const waiting = [gate.wait(1000, clock), gate.wait(1000, clock), gate.wait(1000, clock)];
  gate.release('client');
  assert.deepEqual(await Promise.all(waiting), ['client', 'client', 'client']);
});

test('giving up answers undefined rather than throwing', async () => {
  // A login that needs a 2FA code never lands on its own. A device that waited forever would be one
  // that never gets round to reporting itself unavailable, so expiry is an answer.
  const { clock, fire } = fakeClock();
  const gate = new ReadyGate<string>();
  const waiting = gate.wait(1000, clock);
  fire();
  assert.equal(await waiting, undefined);
  assert.equal(gate.isOpen, false, 'giving up opened the gate');
});

test('a release after a waiter gave up does not resolve it twice', async () => {
  const { clock, fire } = fakeClock();
  const gate = new ReadyGate<string>();
  const waiting = gate.wait(1000, clock);
  fire();
  assert.equal(await waiting, undefined);
  gate.release('client');
  // A second resolution would be silently ignored by the promise; what matters is that the gate no
  // longer holds the caller at all, so the next arrival gets the new value.
  assert.equal(await gate.wait(1000, clock), 'client');
});

test('shutting it again makes the next arrival wait for the next release', async () => {
  // A re-login replaces the client. A device arriving mid-swap must wait for the new one rather than
  // be handed the one being torn down.
  const { clock } = fakeClock();
  const gate = new ReadyGate<string>();
  gate.release('first');
  gate.shut();
  assert.equal(gate.isOpen, false);
  const waiting = gate.wait(1000, clock);
  gate.release('second');
  assert.equal(await waiting, 'second');
});
