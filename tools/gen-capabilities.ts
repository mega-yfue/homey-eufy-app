/**
 * Generate `.homeycompose/capabilities/*.json` from the SDK's own capability tables.
 *
 * Homey capability definitions are static files, so a property with no standard Homey equivalent
 * needs one on disk. Hand-maintaining ~90 of them across nine device families is exactly the
 * per-model drift this app exists to avoid, so they are generated from `CAPABILITY_MODULES` — the
 * same declaration the SDK derives its own getters and setters from.
 *
 *   node tools/gen-capabilities.mjs           write the files
 *   node tools/gen-capabilities.mjs --check   fail if the files are out of date (CI)
 *
 * Titles are derived from the property NAME, never from the SDK's `description`: those descriptions
 * are protocol documentation and carry wire ids, model codes and verification notes that must not
 * reach a user-facing label.
 */

import { mkdirSync, readFileSync, readdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CAPABILITY_MODULES } from '@mega-yfue/eufy-sdk';
import type { PropertySpec } from '@mega-yfue/eufy-sdk';

/** A Homey custom-capability definition, as it is written to `.homeycompose/capabilities/<id>.json`. */
interface CapabilityDefinition {
  type: 'boolean' | 'number' | 'string' | 'enum';
  title: { en: string };
  /** Homey's own hint for a capability. Only the app-owned preferences carry one. */
  desc?: { en: string };
  /** A vendored glyph, added by the pass below rather than by any of the builders. */
  icon?: string;
  getable: boolean;
  setable: boolean;
  uiComponent: string | null;
  /** Homey's capability options. `zoneActivity` lets a `true` mark the device's zone active. */
  options?: { zoneActivity: boolean };
  insights: boolean;
  /** The timeline's line for a change to `true`. Homey renders the change as a blank row without one. */
  insightsTitleTrue?: { en: string };
  /** The timeline's line for a change to `false`. */
  insightsTitleFalse?: { en: string };
  units?: { en: string };
  min?: number;
  max?: number;
  step?: number;
  /** How many decimals Homey shows; it shows one or more where this is absent. */
  decimals?: number;
  values?: { id: string; title: { en: string } }[];
}
import { capabilityIconFor } from '../lib/capability-icon.js';
import { DETECTION_CAPABILITIES } from '../lib/detection.js';
import {
  CATALOG_SEED,
  DEVICE_DOMAINS,
  HOUSE_MODE_KEY,
  PRODUCT_OPTIONS,
  productVariants,
  LOOKUPS,
  LOOKUP_SHAPE,
  STANDARD,
  TILE_UNITS,
  borrowedProperties,
  ownedProperties,
  customIdFor,
  domainVariants,
  hasWriteRoute,
  isTileHidden,
  schemaNarrowsWrite,
  PTZ_CAPABILITY,
  STANDALONE_CAPABILITY,
  CARD_MARKERS,
  SNAPSHOT_CAPABILITY,
  shapeOf,
  variantIdFor,
  writeOnlyMembers,
  type Read,
} from '../lib/capability-map.js';
import { CAPABILITY_TITLES, enumLabel, titleOf } from '../lib/titles.js';
import { expand, reportUntranslated } from './i18n.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, '.homeycompose', 'capabilities');
const check = process.argv.includes('--check');

/**
 * Homey `units` wants a translation object; the SDK gives a bare string, or only a kind that names the unit.
 *
 * A slider gets no "%": Homey multiplies a slider's value by 100 for that unit, as its own 0–1 `dim` and
 * `volume_set` need, so a 0–100 value of 71 reads "7100%". A sensor row shows the value as it is.
 */
function unitsOf(capability: string, spec: PropertySpec, uiComponent: string | null): { en: string } | undefined {
  const unit = TILE_UNITS[`${capability}.${spec.name}`]?.unit ?? spec.unit ?? (spec.kind === 'seconds' ? 's' : undefined);
  return unit && !(unit === '%' && uiComponent === 'slider') ? { en: unit } : undefined;
}

/**
 * A percent-kind number is 0–100 with a known domain, and {@link TILE_UNITS} names the others; everything else is left unbounded,
 * because inventing a range the device does not honour makes the slider lie.
 */
function rangeOf(capability: string, spec: PropertySpec): { min?: number; max?: number; step?: number; decimals?: number } {
  if (spec.kind === 'percent') return { min: 0, max: 100, step: 1 };
  const tile = TILE_UNITS[`${capability}.${spec.name}`];
  return tile ? { min: tile.min, max: tile.max, step: tile.step, decimals: 0 } : {};
}

function definitionFor(capability: string, spec: PropertySpec): CapabilityDefinition | null {
  // `writable` here has to mean exactly what the runtime binding will mean by it, or Homey gets a
  // `setable` capability whose listener can only ever throw — see `hasWriteRoute`. Guard mode is
  // written for the house, not as a property, which `EufyDeviceBase.writeHouseMode` does.
  const writable =
    `${capability}.${spec.name}` === HOUSE_MODE_KEY ||
    (Boolean(spec.writable) && hasWriteRoute(spec.name) && !schemaNarrowsWrite(capability, spec));
  const lookup = LOOKUPS[`${capability}.${spec.name}`];
  const shape = lookup ? LOOKUP_SHAPE : shapeOf({ type: spec.type, writable, labels: spec.enumValues, kind: spec.kind } as Read);
  if (!shape) return null;

  const def: CapabilityDefinition = {
    type: shape.type,
    title: { en: titleOf(spec.name) },
    getable: true,
    // A runtime-catalog read is setable when its SELECTING VERB exists, which is a per-device fact the
    // static definition cannot see — so the definition is setable and the BINDING decides, exactly as
    // it does for a command capability. A device that did not install the verb gets no write listener,
    // so the picker is read-only there.
    setable: lookup ? true : writable,
    // A tile-hidden toggle keeps its capability but shows no button: the control it stands for is a
    // setting, reached from a Flow card rather than the tile. `null` is Homey's "no UI component".
    uiComponent: isTileHidden(capability, spec.name) ? null : shape.uiComponent,
    insights: shape.insights && shape.type !== 'string',
  };

  // A unit belongs to a scalar reading. An enum's value is a NAME — "Low", "Quiet", "Min5" — and the
  // wire happens to store it as a number; appending "%" or "s" to that would label the name with the
  // unit of the number behind it.
  const units = shape.type === 'enum' ? undefined : unitsOf(capability, spec, shape.uiComponent);
  if (units) def.units = units;
  if (shape.type === 'number') Object.assign(def, rangeOf(capability, spec));
  if (shape.type === 'enum') {
    // A runtime-catalog read has no static domain by construction — it ships the seed and the device
    // widens it per install. See CATALOG_SEED in lib/capability-map.ts.
    def.values = lookup
      ? CATALOG_SEED.map((v) => ({ ...v, title: { ...v.title } }))
      : Object.entries(spec.enumValues ?? {}).map(([value, label]) => ({
          id: String(value),
          title: { en: enumLabel(capability, spec.name, String(label)) },
        }));
    // An enum with no declared domain cannot be rendered as a picker.
    if (!def.values.length) return null;
  }
  return def;
}

/** Apply a {@link CAPABILITY_TITLES} override, if this id has one. */
function titled(id: string, def: CapabilityDefinition): CapabilityDefinition {
  const override = CAPABILITY_TITLES[id];
  return override ? { ...def, title: { en: override } } : def;
}

const generated = new Map<string, CapabilityDefinition>();
const skipped: string[] = [];

for (const capability of Object.keys(CAPABILITY_MODULES)) {
  for (const spec of ownedProperties(capability)) {
    // NOT gated on `isUnexposed`, though such a read reaches no device: four already-shipped ids come from
    // unexposed members, and a shipped capability id is never deleted. So the definition stays — inert,
    // installed on nothing — and the gate is applied where it changes what a person sees, in lib/flow.ts.
    // Rule 1 covers it — unless the property's domain is wider than the Homey capability,
    // in which case both are installed (see StandardEntry.alsoCustom).
    const standard = STANDARD[`${capability}.${spec.name}`];
    if (standard && !standard.alsoCustom) continue;
    // NOT skipped for being withheld — see the note above the WITHHELD pass at the end of this file.
    const id = customIdFor(capability, spec.name);
    if (generated.has(id)) continue;
    const def = definitionFor(capability, spec);
    if (!def) {
      skipped.push(`${capability}.${spec.name} (${spec.type})`);
      continue;
    }
    generated.set(id, titled(id, def));
  }

  // Borrowing members are absent from `properties` too — no wire of their own means no PropertySpec —
  // while the manifest publishes them as ordinary reads and `capabilitiesFor` installs them. Without
  // this pass every one of them is a 404 on `addCapability`, which fails the whole reconcile.
  for (const spec of borrowedProperties(capability)) {
    const standard = STANDARD[`${capability}.${spec.name}`];
    if (standard && !standard.alsoCustom) continue;
    const id = customIdFor(capability, spec.name);
    if (generated.has(id)) continue;
    const def = definitionFor(capability, spec);
    if (!def) {
      skipped.push(`${capability}.${spec.name} (${spec.type}, borrowed)`);
      continue;
    }
    generated.set(id, titled(id, def));
  }

  // Write-only members are absent from `properties` — no getter means no PropertySpec — so they need
  // their own pass, or the capability their setter binds to would have no file on disk.
  for (const wo of writeOnlyMembers(capability)) {
    const id = customIdFor(wo.capability, wo.member);
    if (generated.has(id)) continue;
    const def = definitionFor(capability, wo.spec);
    if (!def) {
      skipped.push(`${capability}.${wo.member} (${wo.spec.type}, write-only)`);
      continue;
    }
    // Never charted: Insights plots a value over time, and this one is only ever what Homey last
    // wrote. The chart would be a flat line at the last write, which says nothing about the device.
    generated.set(id, { ...titled(id, def), insights: false });
  }
}

/*
 * A withheld capability keeps its DEFINITION, and only stops being assigned.
 *
 * Deleting the file looked right and broke every paired device. Homey validates a device's whole
 * capability array on every `addCapability`/`removeCapability`, so one id the app no longer defines
 * fails all of them — including the `removeCapability` that would clear it. A device that already
 * carried `eufy_motion_aidetecttype` could therefore neither shed it nor gain anything new: every
 * call answered `Invalid Capability` with a 404, for as long as the definition was missing.
 *
 * So the definitions stay and `capabilitiesFor` does the withholding (lib/capability-map.ts). No
 * device is given one, an installed device sheds the one it has, and nothing appears on a tile.
 *
 * They can be deleted for real once no install still carries one — a release or two, not this one.
 * Until then a definition with nothing assigned to it costs a few hundred bytes of app.json.
 */

/**
 * Ids this app has shipped a definition for and no pass above can produce any more, because the SDK
 * stopped declaring the property behind them.
 *
 * The withheld pass keeps a definition alive while its property still exists. This keeps one alive
 * after the property is gone, which is the same migration trap arriving by a different route: an id
 * a paired device carries must stay defined for that device to shed it, and the SDK dropping a
 * property says nothing about what is already installed on a hub.
 *
 * A definition therefore outlives its property. Entries are verbatim what was last generated —
 * changing one changes what an installed device is validated against. An entry leaves this table
 * when no install can still carry it, which is a release decision and not a consequence of the SDK
 * moving again.
 */
const RETIRED: Record<string, CapabilityDefinition> = {
  // Replaced by Homey's own `measure_battery` — see STANDARD in lib/capability-map.ts.
  eufy_mower_battery: {
    type: 'number',
    title: {
      en: 'Battery',
      nl: 'Accu',
      de: 'Akku',
      fr: 'Batterie',
      da: 'Batteri',
      es: 'Batería',
      it: 'Batteria',
      no: 'Batteri',
      sv: 'Batteri',
      pl: 'Akumulator',
      ru: 'Аккумулятор',
      ko: '배터리',
    },
    getable: true,
    setable: false,
    uiComponent: 'sensor',
    insights: true,
    units: {
      en: '%',
      nl: '%',
      de: '%',
      fr: '%',
      da: '%',
      es: '%',
      it: '%',
      no: '%',
      sv: '%',
      pl: '%',
      ru: '%',
      ko: '%',
    },
    min: 0,
    max: 100,
    step: 1,
    icon: '/assets/capabilities/sliders.svg',
  },
  // eufy-sdk 643b34ba / 91db559d: the mower drops three reads no mower settings bundle makes. Frozen
  // verbatim at what was last generated, so a mower that carries one can still shed it.
  eufy_mower_gpsantitheft: {
    type: 'boolean',
    title: {
      en: 'Gps Anti Theft',
    },
    getable: true,
    setable: false,
    uiComponent: 'sensor',
    insights: true,
    insightsTitleTrue: {
      en: 'Gps Anti Theft turned on',
    },
    insightsTitleFalse: {
      en: 'Gps Anti Theft turned off',
    },
    icon: '/assets/capabilities/shield-exclamation.svg',
  },
  eufy_mower_workangle: {
    type: 'number',
    title: {
      en: 'Work Angle',
      nl: 'Maaihoek',
      de: 'Mähwinkel',
      fr: 'Angle de tonte',
      da: 'Klippevinkel',
      es: 'Ángulo de corte',
      it: 'Angolo di taglio',
      no: 'Klippevinkel',
      sv: 'Klippvinkel',
      pl: 'Kąt koszenia',
      ru: 'Угол стрижки',
      ko: '예초 각도',
    },
    getable: true,
    setable: false,
    uiComponent: 'sensor',
    insights: true,
    units: {
      en: '°',
      nl: '°',
      de: '°',
      fr: '°',
      da: '°',
      es: '°',
      it: '°',
      no: '°',
      sv: '°',
      pl: '°',
      ru: '°',
      ko: '°',
    },
    icon: '/assets/capabilities/sliders.svg',
  },
  eufy_mower_workangleenabled: {
    type: 'boolean',
    title: {
      en: 'Work Angle Enabled',
    },
    getable: true,
    setable: false,
    uiComponent: 'sensor',
    insights: true,
    insightsTitleTrue: {
      en: 'Work Angle Enabled turned on',
    },
    insightsTitleFalse: {
      en: 'Work Angle Enabled turned off',
    },
    icon: '/assets/capabilities/sliders.svg',
  },
  // Not an SDK change: this app's own control, which spent two releases as a tile picker and is a
  // driver setting on the camera and doorbell tiles again (see lib/preferences.ts for the argument).
  // Frozen verbatim at what was last generated, because `EufyCameraDevice.adoptLiveVideo` has to
  // `removeCapability` it off every device that still carries one — and Homey validates the whole
  // capability array on a remove, so an id with no definition fails the very call that would clear
  // it. It leaves this table when no install can still be carrying it.
  // The same story as `eufy_live_video` below, and the same table entry for the same reason: this
  // app's own control, a driver setting again on the camera, doorbell and sensor tiles, frozen here
  // so `adoptPreferences` can still take it off a device that carries one.
  eufy_detection_clear: {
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
    uiComponent: 'slider',
    insights: false,
    units: { en: 'seconds' },
    min: 5,
    max: 300,
    step: 5,
  },
  eufy_live_video: {
    type: 'enum',
    title: { en: 'Live video' },
    desc: {
      en:
        "Where the live picture on this camera's tile comes from. The camera's own RTSP costs this app " +
        'nothing — Homey pulls straight from the station and no video passes through the app. Relaying ' +
        'is the fallback for a station that refuses RTSP (a HomeBase 3 on older firmware does), and it is ' +
        'the only option that uses memory this app does not otherwise need, enough to matter on a Homey Pro. Off ' +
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
  // Not an SDK change either: the SDK still reports a dog (3108/3109/3110) apart from a pet (3106),
  // which is the wire's own distinction and correct. eufy's app offers ONE "Pet detection" switch, so
  // this app presents both as `eufy_detect_pet` (see PRESENTED_AS in lib/detection.ts) and no longer
  // generates this id. Frozen here so the reconcile's `removeCapability` can take it off the devices
  // carrying one — Homey validates the whole array on a remove, so an id with no definition fails the
  // very call that would clear it. It leaves this table when no install can still be carrying one.
  eufy_detect_dog: {
    type: 'boolean',
    title: { en: 'Dog detected' },
    getable: true,
    setable: false,
    uiComponent: 'sensor',
    insights: true,
  },
  // eufy-sdk #136: `camera.videoQuality` was one property standing for two different settings on two
  // different wires. It is now `streamingQuality` (the live view) and `recordingQuality` (what gets
  // stored), so the id that conflated them has no property left behind it.
  eufy_camera_videoquality: {
    type: 'string',
    title: { en: 'Video Quality' },
    getable: true,
    setable: true,
    uiComponent: 'sensor',
    insights: false,
  },
  // A narrowed night-vision picker the 2026-11-13 descriptions had and the 2026-11-26 ones no longer list
  // (`[0, 1, 2]`), so no product's option set generates it any more.
  eufy_camera_nightvision_0_1_2: {
    type: 'enum',
    title: { en: 'Night Vision' },
    getable: true,
    setable: true,
    uiComponent: 'picker',
    insights: false,
    values: [
      { id: '0', title: { en: 'Off' } },
      { id: '1', title: { en: 'Black' } },
      { id: '2', title: { en: 'Color' } },
    ],
    icon: '/assets/capabilities/moon-stars.svg',
  },
  // eufy-sdk #685: the doorbell's live-view quality is written by `camera.streamingQuality` on 1705, so
  // `doorbell.videoQuality` and its `highCompressionEncoding` flag have no property left behind them.
  eufy_doorbell_videoquality: {
    type: 'enum',
    title: { en: 'Video Quality' },
    getable: true,
    setable: false,
    uiComponent: 'sensor',
    insights: false,
    values: [
      { id: '0', title: { en: 'Auto' } },
      { id: '1', title: { en: 'Low' } },
      { id: '2', title: { en: 'Medium' } },
      { id: '3', title: { en: 'High' } },
    ],
    icon: '/assets/capabilities/badge-hd.svg',
  },
  eufy_doorbell_highcompressionencoding: {
    type: 'boolean',
    title: { en: 'High Compression Encoding' },
    getable: true,
    setable: false,
    uiComponent: 'sensor',
    insights: true,
    insightsTitleTrue: { en: 'High Compression Encoding turned on' },
    insightsTitleFalse: { en: 'High Compression Encoding turned off' },
    icon: '/assets/capabilities/file-zip.svg',
  },
  // eufy-sdk #139: 1017 and 1019 are not a pan and a tilt reading — the corrected `ptz` table drops
  // both. (`rotationSpeed` survives that commit: it moved to 6015, so it is still generated.)
  eufy_ptz_panangle: {
    type: 'number',
    title: { en: 'Pan Angle' },
    getable: true,
    setable: false,
    uiComponent: 'sensor',
    insights: true,
    units: { en: '°' },
  },
  eufy_ptz_tiltangle: {
    type: 'number',
    title: { en: 'Tilt Angle' },
    getable: true,
    setable: false,
    uiComponent: 'sensor',
    insights: true,
    units: { en: '°' },
  },
  // eufy-sdk #123: `person_detection` declares no state properties. A person arrives as a push event,
  // and the events own `alarm_motion` and `eufy_detect_person` — see lib/detection.ts.
  eufy_person_detection_persondetected: {
    type: 'boolean',
    title: { en: 'Person Detected' },
    getable: true,
    setable: false,
    uiComponent: 'sensor',
    insights: true,
  },
  eufy_person_detection_persondetection: {
    type: 'boolean',
    title: { en: 'Person Detection' },
    getable: true,
    setable: false,
    uiComponent: 'sensor',
    insights: true,
  },
  // eufy-sdk #123: `storage` declares no state properties. No owned station reports a capacity or
  // SD-card param, and the one id a table could point at (1131) is `deviceStatus` on ten devices.
  eufy_storage_sdcard: {
    type: 'number',
    title: { en: 'SD Card' },
    getable: true,
    setable: false,
    uiComponent: 'sensor',
    insights: true,
  },
  // eufy-sdk #630: the check-in timestamp every security device reports is one `link.lastSeen`, no
  // longer a member of each sensor's own capability, so it is `eufy_link_lastseen` now.
  eufy_contact_lastseen: {
    type: 'number',
    title: { en: 'Last Seen' },
    getable: true,
    setable: false,
    uiComponent: 'sensor',
    insights: true,

  },
  eufy_co_lastseen: {
    type: 'number',
    title: { en: 'Last Seen' },
    getable: true,
    setable: false,
    uiComponent: 'sensor',
    insights: true,

  },
  eufy_leak_lastseen: {
    type: 'number',
    title: { en: 'Last Seen' },
    getable: true,
    setable: false,
    uiComponent: 'sensor',
    insights: true,

  },
  eufy_smoke_lastseen: {
    type: 'number',
    title: { en: 'Last Seen' },
    getable: true,
    setable: false,
    uiComponent: 'sensor',
    insights: true,

  },
  // eufy-sdk #850: a Tuya robot's state is `activity` again, read from the bundle's state table, so
  // `vacuum.clean.workStatus` (DP 15 alone) is gone. Frozen so the robots that carry it can drop it.
  eufy_vacuum_clean_workstatus: {
    type: 'string',
    title: { en: 'Activity' },
    getable: true,
    setable: false,
    uiComponent: 'sensor',
    insights: false,
    icon: '/assets/capabilities/activity.svg',
  },
};

// The snapshot button. This app's own control rather than a property of the camera, so no pass over
// `CAPABILITY_MODULES` can find it either. MOMENTARY: `getable: false` and no Insights, because there
// is no state behind a press to read back or to chart. See SNAPSHOT_CAPABILITY in lib/capability-map.ts
// for what installs it, and `EufyCameraDevice` for what a press runs.
generated.set(SNAPSHOT_CAPABILITY, {
  type: 'boolean',
  title: { en: 'Take a snapshot' },
  desc: {
    en: 'Opens the camera briefly, takes a still, and updates its Snapshot image.',
  },
  getable: false,
  setable: true,
  uiComponent: 'button',
  insights: false,
});

// The pan-tilt marker. Neither a control nor a reading: `uiComponent: null` keeps it off the tile
// entirely, and nothing publishes a value into it. It is here because Homey narrows a Flow card's
// device argument by CAPABILITY and by nothing else — see PTZ_CAPABILITY in lib/capability-map.ts for
// what installs it, and `gen-flow.ts` for the cards that are filtered on it. `getable` because the
// capability schema wants one of the two named, and a marker is read, never pressed.
generated.set(PTZ_CAPABILITY, {
  type: 'boolean',
  title: { en: 'Pan & Tilt' },
  desc: {
    en: 'Marks a camera that can pan and tilt. It has no control of its own — it is what the Pan and Tilt Flow cards are offered on.',
  },
  getable: true,
  setable: false,
  uiComponent: null,
  insights: false,
});

// The standalone marker, the same kind of marker as the pan-tilt one above: no tile row, no value,
// there so the Restart card can be narrowed to the cameras that are their own station. See
// STANDALONE_CAPABILITY in lib/capability-map.ts for what installs it.
generated.set(STANDALONE_CAPABILITY, {
  type: 'boolean',
  title: { en: 'Standalone' },
  desc: {
    en: 'Marks a camera that connects without a HomeBase. It has no control of its own — it is what the Restart Flow card is offered on.',
  },
  getable: true,
  setable: false,
  uiComponent: null,
  insights: false,
});

// A HomeBase's storage. It comes from the station's own report rather than from any property, so no pass
// over `CAPABILITY_MODULES` can find it. See `storageFigures` in lib/drive.ts for the values.
for (const [name, title] of [['total', 'Storage Total'], ['used', 'Storage Used'], ['free', 'Storage Free']] as const) {
  generated.set(`eufy_storage_storage${name}`, {
    type: 'number',
    title: { en: title },
    getable: true,
    setable: false,
    uiComponent: 'sensor',
    insights: true,
    units: { en: 'GB' },
    decimals: 2,
  });
}

// The markers gated on one SDK verb, the same kind again. See CARD_MARKERS in lib/capability-map.ts for
// what installs them.
const CARD_MARKER_COPY: Record<string, { title: string; desc: string }> = {
  eufy_mop_dock: {
    title: 'Mop-washing dock',
    desc: 'Marks a robot whose dock washes and dries the mops. It has no control of its own — it is what the mop Flow cards are offered on.',
  },
  eufy_dust_dock: {
    title: 'Self-emptying dock',
    desc: 'Marks a robot whose dock empties the dust bin. It has no control of its own — it is what the dust bin Flow card is offered on.',
  },
  eufy_smart_follow: {
    title: 'Smart follow',
    desc: 'Marks a robot that can follow a person. It has no control of its own — it is what the Stop following Flow card is offered on.',
  },
  eufy_auto_lock: {
    title: 'Auto-lock',
    desc: 'Marks a lock that can lock itself. It has no control of its own — it is what the auto-lock Flow card is offered on.',
  },
  eufy_passcodes: {
    title: 'Passcodes',
    desc: 'Marks a lock whose passcodes can be managed. It has no control of its own — it is what the passcode Flow cards are offered on.',
  },
  eufy_lid: {
    title: 'Lid',
    desc: 'Marks a drop box whose lid can be opened. It has no control of its own — it is what the Open the lid Flow card is offered on.',
  },
  eufy_mode_notifications: {
    title: 'Notifications per guard mode',
    desc: 'Marks a device whose eufy notifications can be set per guard mode. It has no control of its own — it is what the notification Flow card is offered on.',
  },
  eufy_station_alarm: {
    title: 'Alarm sound',
    desc: 'Marks a station that can sound its alarm. It has no control of its own — it is what the alarm Flow cards are offered on.',
  },
  eufy_rgbcw: {
    title: 'White channels',
    desc: 'Marks a light whose warm and cold white can be set directly. It has no control of its own — it is what the color channels Flow card is offered on.',
  },
  eufy_zoom: {
    title: 'Zoom',
    desc: 'Marks a camera that can zoom. It has no control of its own — it is what the zoom Flow card is offered on.',
  },
};
for (const id of Object.keys(CARD_MARKERS)) {
  const { title, desc } = CARD_MARKER_COPY[id]!;
  generated.set(id, {
    type: 'boolean',
    title: { en: title },
    desc: { en: desc },
    getable: true,
    setable: false,
    uiComponent: null,
    insights: false,
  });
}

// Detection alarms. These come from push EVENTS rather than from any property, so no pass over
// `CAPABILITY_MODULES` can find them — Homey still needs a capability file for each, and only
// `alarm_motion` exists as a standard one. Read-only booleans: the device reports a detection, and
// nothing a user presses could make one true. See lib/detection.ts.
//
// Zone activity, as on Homey's own `alarm_motion`: a detection is activity in the camera's zone. The
// earlier app's detection sensors carried it, and those sensors had Homey's "… turned off for X
// minutes" Flow card, which these without it do not.
for (const [id, title] of Object.entries(DETECTION_CAPABILITIES)) {
  generated.set(id, {
    type: 'boolean',
    title: { en: title },
    getable: true,
    setable: false,
    uiComponent: 'sensor',
    options: { zoneActivity: true },
    insights: true,
  });
}


/*
 * The timeline's lines for a boolean with Insights.
 *
 * Homey logs every change of a capability with Insights on the device's timeline, and a boolean's
 * entry is its `insightsTitleTrue` or `insightsTitleFalse` — without them the change is a row with a
 * time and no words. A detection alarm is named for its event ("Person detected"), so its `true` is
 * that title and its `false` the reset after it; any other boolean reads the way Homey's own do.
 *
 * Before the icon pass, so `icon` stays the last key in every file.
 */
for (const [id, def] of generated) {
  if (def.type !== 'boolean' || !def.insights) continue;
  const name = def.title.en;
  const detection = id in DETECTION_CAPABILITIES;
  generated.set(id, {
    ...def,
    insightsTitleTrue: { en: detection ? name : `${name} turned on` },
    insightsTitleFalse: { en: detection ? `${name} (reset)` : `${name} turned off` },
  });
}

/*
 * The glyph each definition is drawn with.
 *
 * A pass over the finished map rather than a field on the builders: the detection alarms and the
 * app's own preferences are written straight into it and never see `definitionFor`, and a capability
 * that reached a tile without one would be the single blank row among its neighbours. Spreading puts
 * `icon` last in every file, so the key order is the same whichever pass produced the definition.
 *
 * Deliberately BEFORE the RETIRED merge: those entries are frozen at what was last generated (see
 * the note above the table), and nothing is assigned one to draw.
 */
for (const [id, def] of generated) generated.set(id, { ...def, icon: capabilityIconFor(id) });

/*
 * The narrowed pickers of a per-unit domain — one definition per prefix of its options.
 *
 * A picker renders the `values` of its definition and nothing installed at runtime, so a robot that
 * offers four suction levels needs a definition that names four. Each is the base verbatim — title,
 * icon, translations — with only the options cut down, so the tile reads the same whichever one a
 * robot carries. See `domainVariantId` in lib/capability-map.ts for which one that is.
 *
 * After the icon pass, because a variant is drawn with its base's glyph rather than looked up by an id
 * the icon table has never heard of.
 */
for (const key of Object.keys(DEVICE_DOMAINS)) {
  const [capability, property] = key.split('.') as [string, string];
  const base = customIdFor(capability, property);
  const def = generated.get(base);
  if (!def?.values) {
    console.error(`${key} is in DEVICE_DOMAINS but ${base} has no option domain to narrow.`);
    process.exit(1);
  }
  const options = def.values;
  for (const ids of domainVariants(options.map((v) => v.id))) {
    generated.set(variantIdFor(base, ids), { ...def, values: options.filter((v) => ids.includes(v.id)) });
  }
}

/*
 * The narrowed pickers of a per-product domain — one definition per option set a product lists.
 *
 * As the per-unit ones above, each is the base with only its options changed: the set's own values, under
 * the labels the products listing exactly that set give them, since one raw tier means different things on
 * different products. See `productVariantId` in lib/capability-map.ts for which one a device carries.
 */
for (const key of Object.keys(PRODUCT_OPTIONS)) {
  const [capability, property] = key.split('.') as [string, string];
  const def = generated.get(customIdFor(capability, property));
  if (!def?.values) {
    console.error(`${key} has product options but its definition has no option domain to narrow.`);
    process.exit(1);
  }
  for (const variant of productVariants(capability, property)) {
    generated.set(variant.id, {
      ...def,
      values: variant.values.map((v) => ({ id: String(v), title: { en: variant.labels[v] ?? String(v) } })),
    });
  }
}

// A retired id the SDK declares again is not retired, and the frozen copy must not shadow the live
// one: it would pin an installed device to a definition the property has moved on from. Reinstating
// is a decision, so it fails here rather than resolving itself silently.
for (const [id, def] of Object.entries(RETIRED)) {
  if (generated.has(id)) {
    console.error(`${id} is generated again — the SDK declares its property, so drop it from RETIRED.`);
    process.exit(1);
  }
  generated.set(id, def);
}

/**
 * One definition as it is written to disk, with the languages the committed manifest already holds
 * put back on it.
 *
 * The builders above deal in English alone, because the title they derive is English by
 * construction; {@link expand} is the one place the other languages are restored, so a definition
 * keeps its translations across a regeneration whichever pass produced it.
 */
const serialise = (def: CapabilityDefinition): string => `${JSON.stringify(expand(def), null, 2)}\n`;

// Serialised up front so one run reports EVERY new string, rather than the first one the check loop
// happens to reach.
const files = new Map([...generated].map(([id, def]) => [id, serialise(def)]));
reportUntranslated();

if (check) {
  const onDisk = existsSync(OUT) ? readdirSync(OUT).filter((f) => f.endsWith('.json')) : [];
  const expected = [...generated.keys()].map((id) => `${id}.json`).sort();
  const problems: string[] = [];

  for (const f of onDisk) if (!expected.includes(f)) problems.push(`stale: ${f}`);
  for (const id of generated.keys()) {
    const file = join(OUT, `${id}.json`);
    if (!existsSync(file)) {
      problems.push(`missing: ${id}.json`);
      continue;
    }
    if (readFileSync(file, 'utf8') !== files.get(id)!) problems.push(`changed: ${id}.json`);
  }

  if (problems.length) {
    console.error('Generated capabilities are out of date. Run `npm run gen:capabilities`.\n');
    for (const p of problems) console.error(`  ${p}`);
    process.exit(1);
  }
  console.log(`capabilities up to date (${generated.size})`);
  process.exit(0);
}

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
for (const [id, json] of files) writeFileSync(join(OUT, `${id}.json`), json);

console.log(`generated ${generated.size} capabilities`);
if (skipped.length) console.log(`skipped ${skipped.length} unrenderable:\n  ${skipped.join('\n  ')}`);
