/**
 * The per-device preferences this app owns.
 *
 * These are not device state — nothing in `describe()` reports them, and nothing is written to the
 * hardware when one moves. They are choices about how THIS APP treats a device: where its live
 * picture comes from, how long a detection stays latched.
 *
 * They are capabilities rather than driver settings because **Homey's settings schema is static per
 * driver and its capabilities are not**. A `driverSettings` row accepts `attr children highlight hint
 * id label max min pattern step type units value values zwave` — no visibility field of any kind —
 * so every device in a driver shows every row its manifest declares, and nothing at runtime can trim
 * one. Capabilities are reconciled per device from `describe().details`, which is how the rest of
 * this app already decides what a unit exposes.
 *
 * That difference is the whole reason these moved. As driver settings they were shown to every device
 * in a tile: a sensor that detects nothing carried a detection reset time, and every camera a
 * live-video source whether or not anything could serve it. As capabilities they are installed only
 * where the device gives evidence for them — see `capabilitiesFor` — so a unit that cannot use one
 * does not have it at all.
 *
 * The same reasoning is why `rtspUrl` did NOT move and is still a driver setting: it embeds the
 * camera's credentials, and `WITHHELD` in lib/capability-map.ts states that it must never become a
 * visible capability, on a tile or in Insights. A settings label is the one place it may be shown.
 *
 * `@mega-yfue/eufy-sdk` has no say in any of this, which is what makes them app-owned. The precedent
 * is `DETECTION_CAPABILITIES` in lib/detection.ts, declared here and emitted by the same generator.
 */

import { DEFAULT_CLEAR_SECONDS } from './detection.js';

/** Where a camera's live picture comes from, or that it has none. */
export const LIVE_VIDEO = 'eufy_live_video';

/** How long a detection stays latched after it is reported. */
export const DETECTION_CLEAR = 'eufy_detection_clear';

/** What {@link LIVE_VIDEO} can say. */
export type LiveVideo = 'off' | 'rtsp' | 'local';

/**
 * The shipped answer for a camera nobody has chosen for.
 *
 * `rtsp` costs this app no memory — Homey pulls straight from the station — where the relay is the
 * only path whose bytes cross this process. A default that streams through the app would spend a
 * Homey Pro's whole discretionary budget on a camera nobody asked to watch.
 */
export const LIVE_VIDEO_DEFAULT: LiveVideo = 'rtsp';

/** An unset or unrecognised value reads as the default rather than turning live video off. */
export function liveVideoFrom(raw: unknown): LiveVideo {
  return raw === 'off' || raw === 'local' ? raw : LIVE_VIDEO_DEFAULT;
}

/**
 * A capability definition in the shape `tools/gen-capabilities.ts` writes.
 *
 * Declared structurally rather than imported from the tool: `lib/` is what `tools/` reads, never the
 * other way round. A spec proves the two agree.
 */
export interface PreferenceCapability {
  type: 'boolean' | 'number' | 'string' | 'enum';
  title: { en: string };
  desc: { en: string };
  getable: boolean;
  setable: boolean;
  uiComponent: string | null;
  insights: boolean;
  units?: { en: string };
  min?: number;
  max?: number;
  step?: number;
  values?: { id: string; title: { en: string } }[];
}

/**
 * The definitions, with the copy the driver settings used to carry.
 *
 * `desc` is Homey's own hint field for a capability, so the explanation moved with the control rather
 * than being lost in the change — which matters most for live video, where the choice has a real
 * memory cost a person cannot be expected to guess at.
 *
 * Neither goes to Insights. A preference is a step function set once by hand; a chart of it says
 * nothing, and Insights is for readings.
 */
export const PREFERENCE_CAPABILITIES: Readonly<Record<string, PreferenceCapability>> = {
  [LIVE_VIDEO]: {
    type: 'enum',
    title: { en: 'Live video' },
    desc: {
      en:
        "Where the live picture on this camera's tile comes from. The camera's own RTSP costs this app " +
        'nothing — Homey pulls straight from the station and no video passes through the app. Relaying ' +
        'is the fallback for a station that refuses RTSP (a HomeBase 3 does), and it is the only option ' +
        'that uses memory this app does not otherwise need, enough to matter on a Homey Pro. Off ' +
        'registers no live video at all, so the camera is never published or woken for it; snapshots ' +
        'and detections are unaffected either way.',
    },
    getable: true,
    setable: true,
    uiComponent: 'picker',
    insights: false,
    values: [
      { id: 'off', title: { en: 'Off' } },
      { id: 'rtsp', title: { en: "The camera's own RTSP only" } },
      { id: 'local', title: { en: 'RTSP, or relay through this app if it fails' } },
    ],
  },
  [DETECTION_CLEAR]: {
    type: 'number',
    title: { en: 'Detection reset time' },
    desc: {
      en:
        'How long a detection stays on after it is reported. eufy announces a detection but never ' +
        'announces that it has ended, so the app clears it on a timer. Longer gives a Flow condition ' +
        'more time to read it; shorter reacts sooner to the next detection.',
    },
    getable: true,
    setable: true,
    // A slider, because it is a duration with a sensible middle. The range is narrower than the
    // setting's 1–3600 was: an hour-long latch is not a reset time, it is a stuck alarm, and a
    // slider that can express it cannot express the seconds anybody actually wants. `clearSecondsFrom`
    // still accepts and clamps the old range, so a value from before this moved is not rejected.
    uiComponent: 'slider',
    insights: false,
    units: { en: 'seconds' },
    min: 5,
    max: 300,
    step: 5,
  },
};

/** Every preference id, so a spec and the reconciler can name the set rather than repeat it. */
export const PREFERENCE_IDS: readonly string[] = Object.keys(PREFERENCE_CAPABILITIES);

/**
 * The value a freshly installed preference is given.
 *
 * Beside the definitions rather than inside them because Homey's capability schema has no `default`
 * field — the generator writes these files verbatim, so a key it does not know would have to be
 * stripped on the way out. A spec proves every preference has one.
 */
export const PREFERENCE_DEFAULTS: Readonly<Record<string, string | number>> = {
  [LIVE_VIDEO]: LIVE_VIDEO_DEFAULT,
  [DETECTION_CLEAR]: DEFAULT_CLEAR_SECONDS,
};
