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
