/**
 * A lock's state comes from an EVENT, not a param.
 *
 * The SDK is explicit: a smart lock "announces (un)locking as a pushed event rather than holding a
 * param", so its `locked` read is a `guessed` placeholder the evidence gate normally leaves
 * uninstalled, and the real signal is the `lockState` push event. Each such event carries the
 * `LockPushEvent` id (which action/status it was) as `eventType`; this turns that into the boolean the
 * Homey `locked` capability wants — or `undefined` for an alarm/status event that says nothing about
 * whether the bolt is thrown.
 *
 * The writes are the verbs `lock()` / `unlock()`, not a property set — see the `locked` install in
 * lib/capability-map.ts.
 */

import { LockPushEvent } from '@mega-yfue/eufy-sdk';

/** Push events that mean the bolt is now THROWN, whatever drove it (keypad, app, auto, fingerprint…). */
const LOCKED_EVENTS: ReadonlySet<number> = new Set([
  LockPushEvent.MANUAL_LOCK,
  LockPushEvent.KEYPAD_LOCK,
  LockPushEvent.APP_LOCK,
  LockPushEvent.AUTO_LOCK,
  LockPushEvent.PW_LOCK,
  LockPushEvent.FINGER_LOCK,
  LockPushEvent.TEMPORARY_PW_LOCK,
]);

/** Push events that mean the bolt is now DRAWN BACK. */
const UNLOCKED_EVENTS: ReadonlySet<number> = new Set([
  LockPushEvent.MANUAL_UNLOCK,
  LockPushEvent.AUTO_UNLOCK,
  LockPushEvent.PW_UNLOCK,
  LockPushEvent.FINGERPRINT_UNLOCK,
  LockPushEvent.APP_UNLOCK,
  LockPushEvent.TEMPORARY_PW_UNLOCK,
]);

/**
 * The `locked` value a `lockState` event reports, or `undefined` when it carries no direction.
 *
 * Low-power, tamper, offline and status events (513+, 769–771) are real but say nothing about the
 * bolt, so they leave `locked` unchanged rather than guessing.
 */
export function lockedFromEvent(eventType: unknown): boolean | undefined {
  if (typeof eventType !== 'number') return undefined;
  if (LOCKED_EVENTS.has(eventType)) return true;
  if (UNLOCKED_EVENTS.has(eventType)) return false;
  return undefined;
}
