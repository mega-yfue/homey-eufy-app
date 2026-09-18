/**
 * This install's device identity for the eufy cloud.
 *
 * The cloud binds an auth token to a device id (`openudid`), NOT to the account alone, and the SDK
 * derives one from the e-mail when none is given. Two SDK installs on one account therefore present
 * the same identity and each login displaces the other — which is the real cause of the "it keeps
 * logging out" problem the old apps worked around by telling people to make a second eufy account.
 *
 * Giving Homey its own stable id fixes it at the source: the phone app, this app and any other
 * integration each hold a session of their own.
 */

import { randomBytes } from 'node:crypto';

const SETTING = 'openudid';

/** The slice of Homey's settings manager this needs — narrow, so a test can pass a plain object. */
export interface SettingsStore {
  get(key: string): unknown;
  set(key: string, value: unknown): void;
}

/**
 * The stable per-install device id, generated once and persisted.
 *
 * Must not change across restarts or app updates: the token is bound to it, so a new id means a new
 * login (and usually a fresh 2FA prompt).
 *
 * @param settings `this.homey.settings`
 * @returns 32 lowercase hex characters
 */
export function openudid(settings: SettingsStore): string {
  const existing = settings.get(SETTING);
  if (typeof existing === 'string' && /^[0-9a-f]{32}$/.test(existing)) return existing;

  const fresh = randomBytes(16).toString('hex');
  settings.set(SETTING, fresh);
  return fresh;
}

/** The setting a user can pin the trusted-device name with; absent means the default. */
const NAME_SETTING = 'trustedDeviceName';

/** What this install calls itself on the account when no name is pinned. */
export const DEFAULT_DEVICE_NAME = 'Homey';

/**
 * The name this install goes by on the account — the device it signs in as, in eufy's trusted-device
 * list in place of the SDK's default random phone model, and the actor its commands are attributed
 * to in a station's own activity record (who armed it, sounded its siren, worked a lock).
 *
 * Naming it "Homey" (or a pinned name) is the difference between a login the user recognises in their
 * eufy app and a stray "SM-G991B" they might revoke by mistake — and, on the arming side, between a
 * history that shows what the automation did and one that credits every Flow to the account holder,
 * who was asleep. The account tells installs apart by `openudid`, not this string, so every Homey
 * defaulting to the same name is fine — it is a label, not the identity. Set the `trustedDeviceName`
 * setting to pin a different one (useful across two Homeys).
 */
export function trustedDeviceName(settings: SettingsStore): string {
  const raw = settings.get(NAME_SETTING);
  const name = typeof raw === 'string' ? raw.trim() : '';
  return name || DEFAULT_DEVICE_NAME;
}
