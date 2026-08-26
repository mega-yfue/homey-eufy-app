/**
 * What the Homey running this app can actually do.
 *
 * The app ships for both platforms, but they are not equivalent. Homey Pro runs on the user's own
 * network; Homey Cloud runs the app in Athom's datacenter, in a multi-tenant sandbox with no App Web
 * API and no route from a viewer back to the app. Everything that depends on the app **serving**
 * something — the HLS endpoint live video is fetched from — is therefore Pro-only, and no amount of
 * care in the media code changes that.
 *
 * Gating lives here rather than being re-derived at each call site, so "can we do this?" has one
 * answer and a test can pin it.
 */

/** The subset of `this.homey` needed to answer these questions. */
export interface PlatformHost {
  platform?: 'cloud' | 'local';
  platformVersion?: number;
}

/**
 * Whether the app is running on Homey Cloud.
 *
 * `platform` is optional in the SDK types and absent on older firmware, where only Homey Pro existed
 * — so an unset value means local. Defaulting the other way would silently disable media on a Pro
 * that simply did not report itself.
 */
export function isCloud(homey: PlatformHost | undefined): boolean {
  return homey?.platform === 'cloud';
}

/**
 * Whether this Homey can show a live camera stream.
 *
 * Live video is served by an HTTP endpoint inside the app, which `homey.videos.createVideoHLS()` is
 * handed the URL of. On Homey Cloud the app cannot host that endpoint and the viewer could not reach
 * it if it did, so the whole path is unavailable — the camera still pairs, reports state, fires Flows
 * and shows its event snapshot.
 */
export function supportsLiveVideo(homey: PlatformHost | undefined): boolean {
  return !isCloud(homey);
}

/**
 * Whether the app may bind a local HTTP listener at all.
 *
 * Same constraint as live video, named separately because it is a different question: one is a
 * feature, the other is a capability of the host. A future need for a local endpoint should ask this
 * rather than assuming media is the only reason to want one.
 */
export function supportsLocalServer(homey: PlatformHost | undefined): boolean {
  return !isCloud(homey);
}

/**
 * Whether a fresh still can be captured on demand.
 *
 * Distinct from live video: `snapshotStored()` returns the last push thumbnail with no network, P2P
 * or transcoding, so it works on both platforms. `snapshotLive()` opens a media session and shells
 * out to ffmpeg, which is Pro-only for the same reasons as streaming.
 */
export function supportsLiveSnapshot(homey: PlatformHost | undefined): boolean {
  return !isCloud(homey);
}
