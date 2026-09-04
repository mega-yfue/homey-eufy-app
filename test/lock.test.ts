import { test } from 'vitest';
import assert from 'node:assert/strict';
import { LockPushEvent } from '@mega-yfue/eufy-sdk';
import { lockedFromEvent } from '../lib/lock.js';

test('a lock event means locked, whichever way the bolt was thrown', () => {
  for (const e of [
    LockPushEvent.MANUAL_LOCK,
    LockPushEvent.KEYPAD_LOCK,
    LockPushEvent.APP_LOCK,
    LockPushEvent.AUTO_LOCK,
    LockPushEvent.PW_LOCK,
    LockPushEvent.FINGER_LOCK,
    LockPushEvent.TEMPORARY_PW_LOCK,
  ]) {
    assert.equal(lockedFromEvent(e), true, LockPushEvent[e]);
  }
});

test('an unlock event means unlocked', () => {
  for (const e of [
    LockPushEvent.MANUAL_UNLOCK,
    LockPushEvent.AUTO_UNLOCK,
    LockPushEvent.PW_UNLOCK,
    LockPushEvent.FINGERPRINT_UNLOCK,
    LockPushEvent.APP_UNLOCK,
    LockPushEvent.TEMPORARY_PW_UNLOCK,
  ]) {
    assert.equal(lockedFromEvent(e), false, LockPushEvent[e]);
  }
});

test('an alarm or status event carries no direction and leaves the state alone', () => {
  for (const e of [
    LockPushEvent.LOW_POWER,
    LockPushEvent.MECHANICAL_ANOMALY,
    LockPushEvent.DOOR_TAMPER,
    LockPushEvent.STATUS_CHANGE,
    LockPushEvent.LOCK_ONLINE,
  ]) {
    assert.equal(lockedFromEvent(e), undefined, LockPushEvent[e]);
  }
  // And anything that is not a number.
  for (const junk of [undefined, null, 'lock', {}]) {
    assert.equal(lockedFromEvent(junk), undefined, JSON.stringify(junk));
  }
});
