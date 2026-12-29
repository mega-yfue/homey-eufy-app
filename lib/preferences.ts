/**
 * The per-device choices this app owns, as driver settings.
 *
 * These are not device state — nothing in `describe()` reports them, and nothing is written to the
 * hardware when one moves. They are choices about how THIS APP treats a device: where its live
 * picture comes from, how long a detection stays latched, whether a detection's Flows wait for its
 * picture.
 *
 * **They were briefly capabilities, and this records why they are settings again**, because the
 * argument that moved them is sound and simply does not apply to these two.
 *
 * That argument: Homey's settings schema is static per driver and its capabilities are not. A
 * `driverSettings` row accepts `attr children highlight hint id label max min pattern step type
 * units value values zwave` — no visibility field of any kind — so every device in a driver shows
 * every row its manifest declares, where a capability is installed per device from
 * `describe().details`. A control that reaches a device which cannot use it is the failure to avoid.
 *
 * Neither of these reaches one. `live video` is gated on the `camera` or `rtsp` accessor, and
 * `camera` is a CODEC BASELINE — every device on the camera and doorbell tiles has it, including one
 * that has reported nothing at all. The detection latch is gated on the device carrying a detection
 * alarm, which every device on those two tiles and the sensor tile does. Both gates select the whole
 * tile, so a row on those drivers is shown to exactly the same devices the capability was.
 *
 * What the capability could not do is be RELIABLE. A manifest row is static and always renders; a
 * runtime `addCapability` can fail or arrive late and leave the control simply absent, which is how
 * live video came back — reported missing from the tile AND the settings page. A control nobody can
 * find is worse than one shown to a device that will not use it.
 *
 * The driver that made the original cost visible was the catch-all, which accepted every device and
 * so showed a robot vacuum a live-video source. It is gone; the nine tiles are categories again, and
 * each declares only what its own category has. `station`, `lock`, `keypad`, `vacuum`, `mower` and
 * `light` declare neither of these.
 *
 * `rtspUrl` never moved in either direction: it embeds the camera's credentials, and `WITHHELD` in
 * lib/capability-map.ts states that it must never become a visible capability, on a tile or in
 * Insights. A settings label is the one place it may be shown.
 *
 * `@mega-yfue/eufy-sdk` has no say in any of this, which is what makes them app-owned.
 */


/** Where a camera's live picture comes from — a setting on the camera and doorbell tiles. */
export const LIVE_VIDEO_SETTING = 'liveVideo';

/** How long a detection stays latched — a setting on the camera, doorbell and sensor tiles. */
export const DETECTION_CLEAR_SETTING = 'detectionClearSeconds';

/**
 * Whether a detection's Flow cards wait for the detection's own Event image before they fire — a
 * checkbox on the camera and doorbell tiles, off by default.
 *
 * A detection fires in the same tick the SDK starts downloading its thumbnail, so a Flow that sends
 * the Event image straight from the trigger sends the previous detection's picture. On, the cards
 * hold until the new picture is retained, for up to `MAX_WAIT_SECONDS` in lib/event-image.ts, and
 * fire either way. A setting rather than a card argument, so the card's sentence stays the detection
 * alone; every card it applies to says so in its hint (`IMAGE_WAIT_HINT` in lib/flow.ts).
 */
export const EVENT_IMAGE_WAIT_SETTING = 'eventImageWait';

/** Whether Homey refuses to switch the device off — a checkbox on the camera and doorbell tiles, off by default. */
export const ALWAYS_ON_SETTING = 'alwaysOn';

/**
 * Whether a live stream the camera ends at its time limit is published again while a viewer is still
 * connected — a checkbox on the camera and doorbell tiles, shipped off and switched on once for a
 * camera with no battery ({@link restartDefaultsOn}).
 *
 * eufy cameras end a live stream after a few minutes. Off, the view ends there. On, the stream is
 * published again and the viewer's player reconnects to it, so a camera stays streaming for as long
 * as its tile is open — the battery cost the limit exists to avoid, and no cost at all to a camera on
 * mains. See `streamEnded` in lib/camera-device.ts.
 */
export const LIVE_VIDEO_RESTART_SETTING = 'liveVideoRestart';

/**
 * Device store key: {@link LIVE_VIDEO_RESTART_SETTING} was switched on for this camera as its default.
 *
 * A checkbox cannot say "nobody chose", so the default is applied once and remembered here: a person
 * who switches it off again is not overruled at the next start.
 */
export const LIVE_VIDEO_RESTART_DEFAULTED = 'liveVideoRestartDefaulted';

/**
 * Whether {@link LIVE_VIDEO_RESTART_SETTING} is to be switched on as this camera's default: it has no
 * battery to drain, and the default has not been applied to it before.
 *
 * A battery camera is never marked, so one the SDK later learns is mains-powered still gets the
 * default.
 */
export function restartDefaultsOn(camera: { battery: boolean; defaulted: boolean }): boolean {
  return !camera.battery && !camera.defaulted;
}

/**
 * The capabilities these two were briefly held in, and the one thing left to do with them.
 *
 * A shipped capability id is never DELETED (see `AGENTS.md`): Homey validates a device's whole
 * capability array on every add and every remove, so an id the app no longer defines fails the very
 * `removeCapability` that would clear it — stranding every device carrying one. The definitions
 * therefore stay on disk, frozen in `RETIRED` in `tools/gen-capabilities.ts`, and `adoptPreferences`
 * in lib/device-base.ts reads whatever value a device still carries into the matching setting before
 * taking the capability off. Nothing installs them.
 *
 * Keyed BY the setting they moved to, because that pairing is the whole content of the migration and
 * a second table naming it could disagree with this one. An id leaves this map when no install can
 * still be carrying it — a release decision, not a consequence of the code moving on.
 */
export const RETIRED_PREFERENCES: Readonly<Record<string, string>> = {
  [LIVE_VIDEO_SETTING]: 'eufy_live_video',
  [DETECTION_CLEAR_SETTING]: 'eufy_detection_clear',
};

/** What {@link LIVE_VIDEO_SETTING} can say. */
export type LiveVideo = 'off' | 'rtsp' | 'local' | 'relay';

/**
 * The shipped answer for a camera nobody has chosen for.
 *
 * `rtsp` costs this app no memory — Homey pulls straight from the station — where the relay is the
 * only path whose bytes cross this process. A default that streams through the app would spend a
 * Homey Pro's whole discretionary budget on a camera nobody asked to watch.
 *
 * A camera without RTSP has no such choice to make, and is moved to the relay: see {@link relayDefault}.
 */
export const LIVE_VIDEO_DEFAULT: LiveVideo = 'rtsp';

/** An unset or unrecognised value reads as the default rather than turning live video off. */
export function liveVideoFrom(raw: unknown): LiveVideo {
  return raw === 'off' || raw === 'local' || raw === 'relay' ? raw : LIVE_VIDEO_DEFAULT;
}

/**
 * Device store key: who last decided {@link LIVE_VIDEO_SETTING} on this camera. `app` once
 * {@link relayDefault} moved it to the relay, `owner` once a person changed it, absent before either.
 */
export const LIVE_VIDEO_CHOSEN_BY = 'liveVideoChosenBy';

/**
 * What {@link LIVE_VIDEO_SETTING} is to become without being asked, or `undefined` to leave it.
 *
 * A camera without RTSP has no live video at all on the shipped `rtsp`, so it is moved to `relay`. The
 * relay only costs memory while someone watches. A camera can report its RTSP late, for one because it was
 * offline, so a camera this app moved goes back to `rtsp` once it does report it. A person's own choice
 * is never overruled, whichever it is.
 */
export function relayDefault(camera: {
  choice: LiveVideo;
  hasRtsp: boolean;
  canRelay: boolean;
  chosenBy: unknown;
}): 'relay' | 'rtsp' | undefined {
  if (camera.chosenBy === 'owner') return undefined;
  if (!camera.hasRtsp) return camera.choice === 'rtsp' && camera.canRelay ? 'relay' : undefined;
  return camera.choice === 'relay' && camera.chosenBy === 'app' ? 'rtsp' : undefined;
}
