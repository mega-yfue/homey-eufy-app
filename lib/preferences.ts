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
 * **Live video went BACK, and the argument above is why rather than an exception to it.** That
 * argument is about a control reaching a device that cannot use it, and live video never had that
 * problem once the catch-all driver was gone: `camera` is a CODEC BASELINE, so every device on the
 * camera and doorbell tiles reports it and every one of them was installed the capability — a unit
 * that has reported nothing at all still gets it. A settings row on those two drivers is therefore
 * shown to exactly the same devices, and it is shown RELIABLY: a manifest row is static, where a
 * runtime `addCapability` can fail or arrive late and leave the control simply absent. See
 * {@link LIVE_VIDEO_SETTING}. The detection latch stays a capability, where the argument does bite —
 * it spans sensors and cameras alike, and plenty of both latch nothing.
 *
 * `@mega-yfue/eufy-sdk` has no say in any of this, which is what makes them app-owned. The precedent
 * is `DETECTION_CAPABILITIES` in lib/detection.ts, declared here and emitted by the same generator.
 */

import { DEFAULT_CLEAR_SECONDS } from './detection.js';

/**
 * Where a camera's live picture comes from, as a DRIVER SETTING on the camera and doorbell tiles.
 *
 * The live control. `liveVideo` is the same id the row had before it was briefly a capability, so a
 * device that never lost it keeps its value across the move.
 */
export const LIVE_VIDEO_SETTING = 'liveVideo';

/**
 * The capability the choice was briefly held in — RETIRED, and kept named for the one thing left to
 * do with it.
 *
 * A shipped capability id is never deleted (see `AGENTS.md`): Homey validates a device's whole
 * capability array on every add and remove, so an id the app no longer defines fails the very
 * `removeCapability` that would clear it. The definition therefore stays on disk, frozen in
 * `RETIRED` in `tools/gen-capabilities.ts`, and `EufyCameraDevice` reads any value a device still
 * carries into {@link LIVE_VIDEO_SETTING} before taking the capability off — see `adoptLiveVideo`.
 * Nothing installs it.
 */
export const LIVE_VIDEO = 'eufy_live_video';

/** How long a detection stays latched after it is reported. */
export const DETECTION_CLEAR = 'eufy_detection_clear';

/** What {@link LIVE_VIDEO_SETTING} can say. */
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
  [DETECTION_CLEAR]: DEFAULT_CLEAR_SECONDS,
};
