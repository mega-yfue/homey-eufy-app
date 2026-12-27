/**
 * The glyph a generated capability is drawn with on a device tile.
 *
 * Homey draws a standard capability with artwork it ships itself; a custom one gets nothing, so a
 * device carrying thirty of them is thirty identical rows distinguished only by their titles. The
 * `icon` field on a capability definition fixes that, and this is where the choice is made — a
 * presentation decision, so it lives here rather than in the SDK (see `AGENTS.md`).
 *
 * The glyphs are [Bootstrap Icons](https://icons.getbootstrap.com/) 1.13.1, MIT-licensed, vendored
 * verbatim into `assets/capabilities/` with their licence beside them. They paint with
 * `fill="currentColor"` exactly as this app's own driver glyphs do, so Homey themes them for free.
 *
 * The mapping is RULES over the capability id, not a per-id table, for the same reason
 * A device's own glyph is its model's drawing or its driver's: an SDK release that adds a
 * property must produce a sensible icon without an edit here. A rule matches the id — `eufy_`, the
 * SDK capability, the member — and the first match wins, so the ordering below is the decision
 * wherever an id satisfies two.
 */

import { variantBaseOf } from './capability-map.js';

/** A rule: the glyph for an id this pattern claims. First match wins, like the routing table. */
interface IconRule {
  icon: string;
  when: RegExp;
}

/**
 * Ordered rules, specific before general.
 *
 * Grouped by the concept they name rather than by SDK capability, because the concept is what the
 * glyph draws: every volume is a speaker whether it belongs to a siren, a doorbell or a vacuum, and
 * every hours-remaining reading is the part it counts down.
 *
 * The pet glyph is a DOG, and it is this app's own (`assets/capability-glyphs/`) because Bootstrap
 * Icons has no animal at all. It has been a **heart** and then the set's **bird** for exactly that
 * reason, and both are the one case where the nearest available symbol was worse than none: a row
 * reading "Pet detected" beside a love-heart describes how the camera felt, not what it saw. A dog
 * standing for every pet is the same compromise in the honest direction — the art is specific where
 * the title is general, rather than the other way round.
 */
const RULES: readonly IconRule[] = [
  // Identity and addressing, before anything that would claim them by keyword.
  { icon: 'link-45deg', when: /_rtspurl$/ },
  { icon: 'broadcast', when: /_rtspstream$/ },
  { icon: 'record-circle', when: /_recordingmode$/ },
  { icon: 'clock-history', when: /_(lastseen|lasttossat|lastlivesample)$/ },
  { icon: 'heart-pulse', when: /heartrate$/ },
  { icon: 'lungs', when: /bloodoxygen$/ },
  { icon: 'moon-stars', when: /_sleep(start|end)$/ },
  { icon: 'ethernet', when: /macaddress|wifiip$/ },
  { icon: 'wifi', when: /wifissid$/ },
  { icon: 'reception-4', when: /wifisignal$/ },

  // The push detections. Each is its own row on a tile, so each earns its own glyph where the icon
  // set has one.
  { icon: 'person-exclamation', when: /^eufy_detect_stranger$/ },
  { icon: 'person', when: /^eufy_detect_person$/ },
  // `dog` is this app's own, because bootstrap-icons has no animal and its bird — which stood in
  // here — reads as a bird. See the module doc.
  { icon: 'dog', when: /^eufy_detect_pet$/ },
  { icon: 'car-front', when: /^eufy_detect_vehicle$/ },
  { icon: 'emoji-frown', when: /^eufy_detect_crying$/ },
  { icon: 'soundwave', when: /^eufy_detect_sound$/ },
  { icon: 'bell', when: /^eufy_detect_ring$/ },
  { icon: 'box-seam', when: /^eufy_detect_package_delivered$/ },
  { icon: 'box-arrow-up', when: /^eufy_detect_package_taken$/ },
  { icon: 'box', when: /^eufy_detect_package_stranded$/ },

  // The app's own controls: the snapshot button, and the preferences that are settings again.
  { icon: 'camera', when: /^eufy_snapshot$/ },
  { icon: 'hourglass-split', when: /^eufy_detection_clear$/ },
  { icon: 'camera-video', when: /^eufy_live_video$/ },

  { icon: 'shield-lock', when: /^eufy_arming_armingmode$/ },
  { icon: 'geo-alt', when: /^eufy_locate_locating$/ },

  // Quiet hours, on a siren and on a vacuum alike, including the window's two ends.
  { icon: 'moon', when: /donotdisturb/ },

  // Sound. A volume is a volume wherever it is; a ringtone is a choice of tune, not a level, and
  // `…ringtonevolume` has already been claimed by the rule above it.
  { icon: 'volume-up', when: /volume$|loudness$/ },
  { icon: 'music-note-beamed', when: /ringtone$|alarmsoundtype$|hubalarmtone$/ },
  { icon: 'speaker', when: /_speaker$/ },
  { icon: 'mic', when: /audiorecording$/ },
  { icon: 'tags', when: /sounddetectiontype$/ },
  { icon: 'soundwave', when: /sounddetection$/ },

  // Notifications and chimes.
  { icon: 'bell', when: /notification|chime/ },

  // Picture and stream.
  { icon: 'badge-hd', when: /quality$/ },
  { icon: 'file-zip', when: /highcompressionencoding$/ },
  { icon: 'moon-stars', when: /nightvision$/ },
  { icon: 'eye-slash', when: /privacy$/ },
  { icon: 'symmetry-vertical', when: /imageflipped$/ },
  { icon: 'textarea-t', when: /watermark$/ },
  { icon: 'lightbulb', when: /statusled$/ },
  { icon: 'brightness-high', when: /wdrswitch$|brightness$|solarintensity$/ },
  { icon: 'shield-exclamation', when: /antitheft/ },
  { icon: 'camera', when: /livephoto$/ },

  // Power and the solar accessory.
  { icon: 'plug', when: /powersource$/ },
  { icon: 'battery-half', when: /batteryhealth$/ },
  { icon: 'battery-charging', when: /chargestate$/ },
  { icon: 'bar-chart', when: /powerstats$/ },
  { icon: 'sun', when: /solarconnected/ },
  { icon: 'info-circle', when: /camerainfo$/ },

  // Recording windows on a battery camera.
  { icon: 'stop-circle', when: /recordautostop$/ },
  { icon: 'hourglass-split', when: /recordinterval$/ },

  // Motion and the AI that classifies it.
  { icon: 'cpu', when: /aidetecttype$/ },
  { icon: 'person-standing', when: /loiteringdetection$/ },
  { icon: 'person', when: /humanonlyatnight$|smart_follow$/ },
  { icon: 'alarm', when: /snoozetime$/ },
  { icon: 'tools', when: /testmode$/ },
  { icon: 'sliders', when: /sensitivity/ },
  { icon: 'activity', when: /motiondetection$|workstatus$|_activity$/ },

  // Lights, and the effect gallery a strip light plays from.
  { icon: 'palette', when: /colortemp$|colorgradient$/ },
  { icon: 'stars', when: /cloudeffectid$/ },
  { icon: 'magic', when: /lighteffect|smartfollow$|smartmode$/ },
  { icon: 'rulers', when: /lightlength$|area$/ },
  { icon: 'lightbulb', when: /_light$|spotlightenabled$/ },

  { icon: 'lock', when: /auto_lock$/ },
  { icon: 'hash', when: /passcodes$/ },
  { icon: 'collection', when: /_lid$/ },
  { icon: 'arrows-move', when: /_zoom$/ },

  // Movement.
  { icon: 'arrow-clockwise', when: /rotationspeed$/ },

  // Cleaning hardware: the consumables, then what they clean with.
  { icon: 'brush', when: /brushhours$|scraperhours$/ },
  { icon: 'funnel', when: /filterhours$/ },
  { icon: 'droplet-half', when: /watertankhours$|moplevel$|waterlevelswitch$/ },
  { icon: 'droplet', when: /mop|_water$/ },
  { icon: 'trash', when: /dustbaghours$|dustfull|dust_dock$/ },
  { icon: 'cpu', when: /sensorhours$|hardwareversion$/ },
  { icon: 'wind', when: /_suction$/ },
  { icon: 'lightning-charge', when: /boostiq$/ },
  { icon: 'speedometer2', when: /cleaningstrength$/ },
  { icon: 'bounding-box', when: /cleanextent$/ },
  { icon: 'grid', when: /carpetstrategy$/ },
  { icon: 'list-ul', when: /cleantype$/ },
  { icon: 'eye', when: /aisee$/ },
  { icon: 'lock', when: /childlock$/ },
  { icon: 'exclamation-triangle', when: /errorcode$/ },
  { icon: 'exclamation-octagon', when: /poopavoidance$/ },
  { icon: 'slash-circle', when: /suggestrestricted$/ },
  { icon: 'lightning', when: /triggersource$/ },
  { icon: 'play-circle', when: /resumeclean$/ },
  { icon: 'arrow-repeat', when: /cruisecontinue$/ },
  // The robot's pet mode, drawn with the same glyph as the pet detections: one animal, one glyph.
  { icon: 'dog', when: /petmode$/ },
  { icon: 'power', when: /_power$/ },
  { icon: 'translate', when: /voicepack/ },
  { icon: 'house-door', when: /dockstate$/ },

  // The map a vacuum cleans against.
  { icon: 'layers', when: /maplayers$/ },
  { icon: 'map', when: /map$/ },

  // Counters and clocks, last of the vacuum rules because their suffixes are the most general.
  { icon: 'calendar-check', when: /schedulecount$/ },
  { icon: 'collection', when: /scenecount$/ },
  { icon: 'hash', when: /count$|cleantimes$/ },
  { icon: 'stopwatch', when: /time$|duration$|minutes$/ },
  { icon: 'tag', when: /version$/ },
  { icon: 'gear', when: /mode$/ },
];

/**
 * The glyph for an id no rule claims, by the SDK capability its id is built from.
 *
 * Keyed by the `eufy_<capability>_` prefix rather than parsed out of the id: a capability name can
 * itself contain an underscore (`vacuum_clean`, `smart_light`), so splitting the id is ambiguous
 * while matching the prefix is not.
 */
const DOMAIN_FALLBACK: Readonly<Record<string, string>> = {
  arming: 'shield-lock',
  audio: 'speaker',
  battery: 'battery-half',
  camera: 'camera-video',
  contact: 'door-open',
  detect: 'bounding-box',
  detection: 'bounding-box',
  doorbell: 'bell',
  leak: 'droplet',
  light: 'lightbulb',
  live: 'camera-video',
  locate: 'geo-alt',
  motion: 'activity',
  person_detection: 'person',
  ptz: 'arrows-move',
  rtsp: 'broadcast',
  siren: 'bell',
  smart_light: 'lightbulb',
  smoke: 'fire',
  storage: 'sd-card',
  suction: 'wind',
  vacuum_clean: 'robot',
  vacuum_dock: 'house-door',
};

/** Everything that is neither claimed by a rule nor by a known capability: a nameless setting. */
const FALLBACK = 'sliders';

/** Where the vendored glyphs live, as Homey resolves a capability `icon` — from the app root. */
const ICON_DIR = '/assets/capabilities';

/** The capability id prefix the generator builds every custom id with (`customIdFor`). */
const PREFIX = 'eufy_';

/** The glyph NAME for a capability id, which is also the basename of its file. */
export function iconNameFor(id: string): string {
  const rule = RULES.find((r) => r.when.test(id));
  if (rule) return rule.icon;

  const rest = id.startsWith(PREFIX) ? id.slice(PREFIX.length) : id;
  for (const [capability, icon] of Object.entries(DOMAIN_FALLBACK)) {
    if (rest === capability || rest.startsWith(`${capability}_`)) return icon;
  }
  return FALLBACK;
}

/**
 * The `icon` a generated capability definition carries. A narrowed variant is drawn with its base's glyph
 * (`eufy_camera_nightvision_100_102` as `eufy_camera_nightvision`), as its definition is the base's.
 *
 * @param id the generated capability id (`eufy_camera_nightvision`)
 * @returns an app-root-relative path, which is how Homey resolves a capability icon
 */
export function capabilityIconFor(id: string): string {
  return `${ICON_DIR}/${iconNameFor(variantBaseOf(id) ?? id)}.svg`;
}

/**
 * Every glyph this module can name, so exactly those are vendored and none is shipped unreachable.
 *
 * Derived from the tables rather than listed as a third one that could disagree with them — the same
 * reason this list is derived from the rules rather than written out twice. A capability naming a file that is not there
 * is a row with a broken icon, and `homey app validate` fails the build on it.
 */
export const ICON_NAMES: readonly string[] = [
  ...new Set([...RULES.map((r) => r.icon), ...Object.values(DOMAIN_FALLBACK), FALLBACK]),
].sort();
