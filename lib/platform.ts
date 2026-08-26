/**
 * Which Homey this app is running on, and the one media difference that follows from it.
 *
 * Homey's video API — `homey.videos.createVideo*` plus `Device#setCameraVideo` — is documented as
 * available on Homey Pro (2023–2026) and Homey Pro mini since v12.7.0, **and on Homey Cloud**. So
 * live video is not a Pro-only feature and this module does not gate it. An earlier version did, on
 * the reasoning that Homey Cloud runs the app in Athom's datacenter and therefore could not host or
 * reach the HLS endpoint; that was an inference about the platform, not a documented limit, and it
 * was wrong.
 *
 * What genuinely differs is how the endpoint is ADDRESSED, which is what this module answers.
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
