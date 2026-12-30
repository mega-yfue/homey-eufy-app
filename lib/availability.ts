/**
 * Turning the SDK's liveness facts into Homey's available/unavailable, which is a threshold decision
 * the SDK deliberately refuses to make.
 *
 * The SDK exposes `lastSeenMs` and verified availability observations but no `online` boolean, because
 * the right threshold differs per device: a mains camera reports constantly, while a battery contact
 * sensor can be silent for days and be perfectly healthy. Marking that sensor unavailable after an
 * hour would be wrong; marking a wired HomeBase available after a day of silence would be worse.
 *
 * So the threshold lives here, per codec, and is the app's opinion rather than the SDK's.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/**
 * How long a device of each codec may stay silent before Homey calls it unavailable.
 *
 * Generous on purpose. A false "unavailable" trains people to ignore the state; a late one costs
 * nothing, because the capability values carry their own timestamps and realtime events arrive
 * regardless.
 */
const SILENCE_BUDGET_MS: Readonly<Record<string, number>> = {
  station: 6 * HOUR, // mains-powered and always connected
  // A battery camera or doorbell behind a HomeBase reports only when it wakes, and its cloud params
  // move only when its charge does — a quiet one is silent for days while working. A wired one that is
  // its own station is vouched for by its open session instead (lib/station-liveness.ts).
  camera: 7 * DAY,
  doorbell: 7 * DAY,
  lock: 2 * DAY,
  keypad: 7 * DAY, // reports on use, and little else
  sensor: 7 * DAY, // by design near-silent; this is the one that must not flap
  // Never: a robot's data points arrive only over its realtime wire, and the cloud params `lastSeenMs` is
  // built from are not among them. Docked it reports nothing, and a restart forgets when it last did.
  vacuum: Infinity,
  mower: 2 * DAY,
  light: 12 * HOUR,
  printer: 7 * DAY,
  // Never: its one moving param is its charge, which stays at 100 for as long as it is docked, and it has
  // no P2P session or detection to vouch for it. Its silence says nothing, so it cannot count against it.
  display: Infinity,
  tracker: 7 * DAY,
  care: 7 * DAY, // a sock reports only while it is worn, so days in a drawer are normal
};

/** Fallback for a codec not listed above — deliberately the most forgiving value in the table. */
const DEFAULT_BUDGET_MS = 7 * DAY;

/**
 * The most recent of several proofs of life, or `undefined` when none of them is a usable stamp.
 *
 * A device's own cloud report is the portable proof and usually the only one, but it is not always the
 * best one available: a station's params are settings that barely move, while an open session to it and
 * the cameras it relays both say it is up. See lib/station-liveness.ts for where the other proofs come
 * from. This only picks the newest — which of them exist is not this module's business.
 */
export function lastAlive(...stamps: readonly (number | undefined)[]): number | undefined {
  let newest: number | undefined;
  for (const ms of stamps) {
    if (typeof ms !== 'number' || !Number.isFinite(ms)) continue;
    if (newest === undefined || ms > newest) newest = ms;
  }
  return newest;
}

/**
 * The newest moment this device has been known alive, across every observation this process has made.
 *
 * `lastSeenMs` IS ALLOWED TO GO BACKWARDS, and on a device whose cloud parameters sit still it does so
 * at the poll interval, all day. The SDK derives the stamp from the newest `update_time` across the
 * CLOUD parameters, and additionally stamps its in-memory record with `Date.now()` whenever the device
 * reports over its realtime wire — but the next cloud refresh rebuilds that record from the list
 * response, so the realtime stamp is dropped and the value falls back to the older parameter one.
 *
 * On a device whose parameters move on their own that is invisible: both values are well inside the
 * budget. On one whose cloud record is effectively static it is not, because the two values fall on
 * opposite sides of the threshold — so every realtime report published the device as reachable and
 * every cloud refresh took it away again, for as long as it stayed paired. See
 * docs/investigations/standalone-camera-availability.md.
 *
 * Taking the newest over TIME is sound for exactly the reason {@link lastAlive} takes it across
 * sources: every stamp is a POSITIVE observation, so a later one can only add to what is known and
 * never withdraw it. A device that has genuinely gone away stops producing stamps, and the remembered
 * one ages past the budget exactly as the SDK's own would have.
 *
 * Clamped to `now`, because a stamp from the future is a clock disagreement rather than a fresher
 * proof — and unlike the SDK's, one remembered here would hold the device reachable forever.
 *
 * @param remembered the answer from the previous call, or `undefined` on the first
 * @param now injectable clock, for tests
 * @param stamps every proof of life readable right now
 */
export function everAlive(
  remembered: number | undefined,
  now: number,
  ...stamps: readonly (number | undefined)[]
): number | undefined {
  const newest = lastAlive(remembered, ...stamps);
  return newest === undefined ? undefined : Math.min(newest, now);
}

/**
 * Whether a device should be presented as reachable.
 *
 * A device that has never reported is treated as reachable: absence of evidence at startup is not
 * evidence of absence, and the alternative is every device pairing into an unavailable state.
 *
 * @param codec the SDK codec
 * @param lastSeenMs epoch ms of the last cloud report
 * @param now injectable clock, for tests
 */
export function reachability(
  codec: string,
  lastSeenMs: number | undefined,
  now: number = Date.now(),
): { reachable: boolean; silentMs?: number; budgetMs: number } {
  const budgetMs = SILENCE_BUDGET_MS[codec] ?? DEFAULT_BUDGET_MS;
  if (typeof lastSeenMs !== 'number' || !Number.isFinite(lastSeenMs)) {
    return { reachable: true, budgetMs };
  }
  const silentMs = Math.max(0, now - lastSeenMs);
  return { reachable: silentMs <= budgetMs, silentMs, budgetMs };
}

/**
 * How often Homey is told a device was seen, at most, and how fresh the proof must be to tell it.
 *
 * Homey keeps its own `lastSeenAt` per device and, since v12.6.1, its mobile app shows "This device
 * hasn't been seen for a while" on a device whose stamp has aged — independently of availability, so a
 * device this app holds available still carried the banner. `Device#setLastSeenAt()` stamps it with the
 * moment of the call, which is why only a proof about as recent as the call may trigger one: a cloud
 * stamp from yesterday is proof the device was alive yesterday, not now.
 */
export const SEEN_INTERVAL_MS = 5 * MINUTE;

/**
 * Whether to tell Homey this device was seen just now.
 *
 * @param aliveMs the newest proof of life, from {@link everAlive}
 * @param lastMarkedMs when Homey was last told, or `undefined` if never in this process
 * @param now injectable clock, for tests
 */
export function shouldMarkSeen(aliveMs: number | undefined, lastMarkedMs: number | undefined, now: number): boolean {
  if (aliveMs === undefined || now - aliveMs > SEEN_INTERVAL_MS) return false;
  return lastMarkedMs === undefined || now - lastMarkedMs >= SEEN_INTERVAL_MS;
}

/** A reason string for `setUnavailable`, in hours because minutes read as noise at these scales. */
export function silenceReason(silentMs: number): string {
  const hours = Math.floor(silentMs / HOUR);
  if (hours < 48) return `No report from this device for ${hours} hours.`;
  return `No report from this device for ${Math.floor(hours / 24)} days.`;
}
