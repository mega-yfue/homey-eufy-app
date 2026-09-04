import { test } from 'vitest';
import assert from 'node:assert/strict';
import { withTimeout, type TimeoutClock } from '../lib/with-timeout.js';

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
  return { clock, fire: () => timers.forEach((fn) => fn()), pending: () => timers.size };
}

const boom = () => new Error('timed out');

test('a fast operation resolves with its value, and the timer is cleared', async () => {
  const { clock, pending } = fakeClock();
  const value = await withTimeout(Promise.resolve('ok'), 1000, boom, clock);
  assert.equal(value, 'ok');
  assert.equal(pending(), 0, 'the timer is cleared on settle');
});

test('a slow operation rejects with the supplied error when the timeout fires', async () => {
  const { clock, fire } = fakeClock();
  let notified = false;
  const never = new Promise<string>(() => {});
  const raced = withTimeout(never, 1000, boom, clock, () => (notified = true));
  fire();
  await assert.rejects(raced, /timed out/);
  assert.ok(notified, 'onTimeout ran');
});

test("an operation's own rejection propagates as an Error", async () => {
  const { clock } = fakeClock();
  await assert.rejects(withTimeout(Promise.reject('nope'), 1000, boom, clock), /nope/);
});

test('a late rejection after the timeout is swallowed, not left unhandled', async () => {
  const { clock, fire } = fakeClock();
  let rejectOp!: (err: unknown) => void;
  const op = new Promise<string>((_, reject) => (rejectOp = reject));
  const raced = withTimeout(op, 1000, boom, clock);
  fire();
  await assert.rejects(raced, /timed out/);
  // The operation loses the race and only fails afterwards. Its handler is still attached, so this
  // rejection is consumed rather than surfacing as an unhandled rejection (fatal on Homey).
  rejectOp(new Error('late failure'));
  await new Promise((r) => setTimeout(r, 0));
});

test('a late resolution after the timeout does not change the settled result', async () => {
  const { clock, fire } = fakeClock();
  let resolveOp!: (v: string) => void;
  const op = new Promise<string>((resolve) => (resolveOp = resolve));
  const raced = withTimeout(op, 1000, boom, clock);
  fire();
  await assert.rejects(raced, /timed out/);
  resolveOp('too late'); // must not throw or flip the result
  await new Promise((r) => setTimeout(r, 0));
});
