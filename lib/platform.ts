/**
 * Which Homey this app is running on, and the one media difference that follows from it.
 *
 * Homey's video API — `homey.videos.createVideo*` plus `Device#setCameraVideo` — is documented as
 * available on Homey Pro (2023–2026) and Homey Pro mini since v12.7.0, **and on Homey Cloud**. The API
 * is there on Cloud; what this app can hand it is not (see below).
 *
 * It is not, however, on every Homey this app runs on, and a host that lacks it says so only when
 * asked: `homey.videos` is handed out regardless and `createVideo*` throws "Videos are not supported
 * on this Homey". {@link isVideoUnsupported} reads that refusal, which is what lets the media stack
 * discover the answer once instead of stack-tracing it per camera.
 *
 * What genuinely differs is REACHABILITY, and it rules out both live paths on Homey Cloud. eufy's own
 * RTSP server is on the local network, and Cloud runs the app in Athom's datacenter with no route to
 * the customer's LAN. The relay through this app needs a P2P session to the station, and that does
 * not connect from the datacenter either (every station timed out on the first Cloud runs; the SDK
 * has no PPCS relay to fall back on). The relay's `127.0.0.1` URL is not the obstacle: Homey's WebRTC
 * proxy fetches it, not the viewer. So a Cloud install has no live video. That is the one media
 * difference this module answers.
 *
 * **That LAN constraint is on the Homey-to-station leg only.** A Homey Pro runs go2rtc, which relays a
 * registered stream out to a viewer who is not on the home network — so a Pro install is not
 * LAN-only for the person watching. A Cloud install has no box in the home to run that relay, which
 * is why the platform difference survives it. See `docs/plan/04-media.md`.
 */

/** The subset of `this.homey` needed to answer these questions. */
export interface PlatformHost {
  platform?: 'cloud' | 'local';
  platformVersion?: number;
}

/**
 * Whether the app is running on Homey Cloud.
 *
 * `platform` is optional in the SDK types and absent on firmware from before Homey Cloud existed, so
 * an unset value means local — the platform that was the only one at the time.
 */
export function isCloud(homey: PlatformHost | undefined): boolean {
  return homey?.platform === 'cloud';
}

/**
 * Whether an error means THIS HOMEY cannot register video at all.
 *
 * `homey.videos` exists on every firmware this app runs on, so its presence is not evidence: a Homey
 * that does not support video still hands out the manager and refuses inside `createVideo*` with
 * "Videos are not supported on this Homey". There is no flag to read beforehand — the refusal IS the
 * answer — so this reads it off the error, and the caller latches it rather than asking once per
 * camera. Matched loosely because the only thing this app controls is which of its own log lines the
 * refusal produces: missing the match costs a stack trace per camera, never a lost feature.
 */
export function isVideoUnsupported(err: unknown): boolean {
  const message = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  return /videos?\s+(?:are|is)\s+not\s+supported/i.test(message);
}

/**
 * Whether the media endpoint should be addressed by Homey's LAN address rather than loopback.
 *
 * On Homey Pro the app and the thing fetching the stream are on the same network but not necessarily
 * the same host, so the URL is built from `homey.cloud.getLocalAddress()`. On Homey Cloud there is no
 * LAN address to speak of, and the fetch happens inside the same sandbox, so loopback is the honest
 * address to hand back.
 *
 * Unverified on a real Homey Cloud install — see the open questions in `docs/plan/04-media.md`. It is
 * the addressing that is uncertain, not whether video is supported.
 */
export function usesLocalAddress(homey: PlatformHost | undefined): boolean {
  return !isCloud(homey);
}
