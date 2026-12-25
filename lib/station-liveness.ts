/**
 * Proof that a HomeBase is up, from sources other than its own cloud params.
 *
 * `lastSeenMs` — the only liveness fact lib/availability.ts had to work with — is the newest
 * `update_time` across a device's CLOUD params, and that stamp moves only when a param's VALUE moves.
 * For a camera that is a close proxy for health: battery, signal and the counters behind every
 * detection change on their own, all day. A HomeBase's params are SETTINGS — a guard mode, a couple of
 * volumes — and a household changes those a handful of times a year. So a HomeBase that is wired in,
 * relaying four cameras and answering every command still looks, through `lastSeenMs` alone, like it
 * has said nothing since the last time somebody armed it. Held to the six-hour budget that
 * lib/availability.ts gives stations precisely BECAUSE they are mains-powered, it goes unavailable
 * overnight while every camera behind it stays available — which is the bug this module exists for.
 *
 * Three proofs, all positive and all cheap:
 *
 *  1. **An open P2P session to the station.** A wired station's session is persistent — the SDK warms
 *     it at login and never idle-detaches it — so a connected session is present-tense proof the
 *     station answered a handshake.
 *
 *  2. **A device the station covers, reporting.** A HomeBase-attached camera reaches the cloud THROUGH
 *     its HomeBase, so the camera's own `lastSeenMs` is also a lower bound on when its station was
 *     last alive — and so is a detection it sent, which travels the same way and moves no cloud param.
 *
 *  3. **eufy's own verdict.** An NVR (S4 Max) is driven over WebRTC, so it never appears among the P2P
 *     sessions, and the wired cameras behind it have params as still as its own. The SDK works out the
 *     vendor app's `device_is_online` for it; "true" there is what the eufy app shows as connected.
 *
 * Only ever positive. The SDK's docs are explicit that the ABSENCE of a P2P session says nothing —
 * sessions open on demand and battery stations detach when idle — and nothing here reads it as
 * evidence of anything: no proof simply leaves the device's own stamp to decide, exactly as before.
 */

import { lastAlive } from './availability.js';

/** The minimum this needs of an SDK P2P session; `getP2pSessions()` returns a map of them. */
export interface SessionLike {
  isConnected?: boolean;
}

/** The minimum this needs of an SDK `DeviceState`, for one device that might be covered. */
export interface CoveredDevice {
  sn: string;
  /** The station this device's traffic belongs to. A device with no parent answers its own serial. */
  stationSn?: string;
  lastSeenMs?: number;
  /** When this device last sent a detection in this process, which `lastSeenMs` does not carry. */
  detectedMs?: number;
}

/** Where a station's proof of life came from, and how recent it is. */
export interface StationProof {
  source: 'p2p' | 'online' | 'relayed';
  ms: number;
}

/**
 * Whether `sn` is its own station, and so has a session of its own that can vouch for it.
 *
 * A HomeBase is, and so is every standalone camera — an indoor cam, a wired floodlight — because the
 * SDK keys a device with no parent under its own serial. Those standalone units are exactly the ones
 * whose cloud params sit still: a mains indoor cam has no battery or signal reading moving on its own,
 * so through `lastSeenMs` alone it goes as silent as an untouched HomeBase and was marked unavailable
 * while it streamed. Its wired session is warmed at login and kept persistent, the same proof a
 * HomeBase already had. A device behind a HomeBase answers `false`: an open session to its station
 * proves the station, not the camera.
 *
 * @param codec the SDK codec — a station answers for itself even when its state cannot be read
 * @param stationSn the station the SDK keys this device's session under, when known
 */
export function answersForItself(sn: string, codec: string, stationSn: string | undefined): boolean {
  return codec === 'station' || stationSn === sn;
}

/**
 * Whether the SDK keys `sn`'s session under its own serial — the device is its own station, with no
 * HomeBase above it. `undefined` while the client has no state for it, which callers read as unknown
 * rather than as either answer.
 */
export function ownsItsSession(
  client: { deviceState(sn: string): { stationSn: string } } | undefined,
  sn: string,
): boolean | undefined {
  try {
    const state = client?.deviceState(sn);
    return state ? state.stationSn === sn : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether this key names a session that belongs to `sn`.
 *
 * A station's own session is filed under its serial. A station serving more than one camera at once
 * also holds a session per extra camera, keyed `<stationSn>#live:<channel>` — those run over the same
 * station and prove it up just as well, so they count too.
 */
function keyIsFor(key: string, sn: string): boolean {
  return key === sn || key.startsWith(`${sn}#`);
}

/**
 * The best proof that the station `sn` is up, or `undefined` when nothing vouches for it.
 *
 * A live session wins over a relayed report because it is true NOW, where the newest report is only a
 * lower bound; when there is no session the newest covered report stands in for one.
 *
 * A covered device vouches with the newer of its cloud stamp and its last detection. A detection
 * reaches the cloud through the station and moves no cloud param, so the stamp alone misses it: a
 * HomeBase S1 Pro with no session open was marked unreachable five minutes after a camera behind it
 * reported a person, and stayed so until a doorbell's params moved half an hour later — measured in a
 * user's diagnostics log.
 *
 * @param sn the station's serial
 * @param sessions the SDK's currently open P2P sessions, or `undefined` when they can't be read
 * @param covered every OTHER device the app knows a state for — those not on this station are ignored
 * @param now injectable clock, for tests
 * @param online the SDK's `device_is_online` for the station; anything but `"true"` proves nothing
 */
export function stationProof(
  sn: string,
  sessions: ReadonlyMap<string, SessionLike> | undefined,
  covered: Iterable<CoveredDevice>,
  now: number = Date.now(),
  online?: string,
): StationProof | undefined {
  for (const [key, session] of sessions ?? []) {
    if (keyIsFor(key, sn) && session?.isConnected) return { source: 'p2p', ms: now };
  }
  if (online === 'true') return { source: 'online', ms: now };

  let newest: number | undefined;
  for (const dev of covered) {
    // Never the station itself: its own stamp is the one being corroborated, and letting it vouch for
    // itself would make every station permanently available.
    if (dev.sn === sn || dev.stationSn !== sn) continue;
    newest = lastAlive(newest, dev.lastSeenMs, dev.detectedMs);
  }
  // A report stamped in the future is a clock disagreement, not a fresher proof — clamp it, the way
  // reachability() already clamps negative silence.
  return newest === undefined ? undefined : { source: 'relayed', ms: Math.min(newest, now) };
}
