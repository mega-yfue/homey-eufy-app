import { test } from 'vitest';
import assert from 'node:assert/strict';
import { WriteHold } from '../lib/write-hold.js';

/** A hold on a clock the spec moves, so a ten-minute ceiling costs no time to test. */
function hold() {
  let clock = 0;
  const writes = new WriteHold(() => clock);
  return {
    writes,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

test('a report that contradicts a fresh write is held back', () => {
  const { writes, advance } = hold();
  writes.hold('onoff', true, 600_000);
  advance(3_000);
  assert.equal(writes.admits('onoff', false), false);
  advance(60_000);
  assert.equal(writes.admits('onoff', false), false);
});

test('the first report that agrees with the write ends the hold', () => {
  const { writes } = hold();
  writes.hold('onoff', true, 600_000);
  assert.equal(writes.admits('onoff', true), true);
  assert.equal(writes.admits('onoff', false), true);
});

test('once the ceiling passes, the device is believed again', () => {
  const { writes, advance } = hold();
  writes.hold('onoff', true, 600_000);
  advance(600_000);
  assert.equal(writes.admits('onoff', false), true);
  assert.equal(writes.admits('onoff', false), true);
});

test('a release publishes the next report whatever it says', () => {
  const { writes } = hold();
  writes.hold('onoff', true, 600_000);
  writes.release('onoff');
  assert.equal(writes.admits('onoff', false), true);
});

test('a hold is per capability, and a later write replaces an earlier one', () => {
  const { writes } = hold();
  writes.hold('onoff', true, 600_000);
  assert.equal(writes.admits('volume_set', 0.2), true);
  writes.hold('onoff', false, 600_000);
  assert.equal(writes.admits('onoff', true), false);
  assert.equal(writes.admits('onoff', false), true);
});
