/**
 * Which Homey this app is running on, and the one media difference that follows from it.
 *
 * Homey's video API — `homey.videos.createVideo*` plus `Device#setCameraVideo` — is documented as
 * available on Homey Pro (2023–2026) and Homey Pro mini since v12.7.0, **and on Homey Cloud**. So
 * live video is not a Pro-only feature and this module does not gate it.
 *
 * What genuinely differs is REACHABILITY: live video is eufy's own RTSP server on the local network,
 * and Homey Cloud runs the app in Athom's datacenter with no route to the customer's LAN — so a Cloud
 * install has no live video, while snapshots (which go through the SDK, not the LAN) still work. That
 * is the one media difference this module answers.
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
