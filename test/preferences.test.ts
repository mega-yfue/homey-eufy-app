import { test } from 'vitest';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { capabilityIconFor } from '../lib/capability-icon.js';
import { capabilitiesFor, WITHHELD } from '../lib/capability-map.js';
import { DEFAULT_CLEAR_SECONDS, clearSecondsFrom } from '../lib/detection.js';
import {
  DETECTION_CLEAR,
  LIVE_VIDEO,
  LIVE_VIDEO_DEFAULT,
  LIVE_VIDEO_SETTING,
  PREFERENCE_CAPABILITIES,
  PREFERENCE_DEFAULTS,
  PREFERENCE_IDS,
  liveVideoFrom,
} from '../lib/preferences.js';
import { TILES } from '../lib/routing.js';

/** A manifest with one detail per capability named, and the events given to the first. */
const manifest = (capabilities, events = []) => ({
  details: capabilities.map((capability, i) => ({
    capability,
    reads: [],
    actions: [],
    events: i === 0 ? events : [],
  })),
});

const capsOf = (...args) => capabilitiesFor(manifest(...args)).capabilities;

test('live video is a driver setting again, and nothing installs the capability', () => {
  // It reached every camera-codec device as a capability, because `camera` is a codec baseline — so
  // the per-device gating it was moved for was never actually selecting anything. A settings row on
  // the two camera tiles is shown to the same devices and, being static, cannot fail to appear.
  for (const caps of [['camera'], ['rtsp'], ['vacuum_clean'], ['lock'], ['arming']]) {
    assert.ok(!capsOf(caps).includes(LIVE_VIDEO), `${caps} was still installed the retired capability`);
  }
  assert.ok(!PREFERENCE_IDS.includes(LIVE_VIDEO), 'the retired capability is still being installed');
});

test('the live-video row is on the two camera tiles and no others', () => {
  for (const tile of TILES) {
    const manifest = JSON.parse(readFileSync(`drivers/${tile}/driver.compose.json`, 'utf8'));
    const declared = JSON.stringify(manifest.settings ?? []).includes(`"${LIVE_VIDEO_SETTING}"`);
    const wanted = tile === 'camera' || tile === 'doorbell';
    assert.equal(declared, wanted, `drivers/${tile} ${declared ? 'declares' : 'is missing'} the live-video row`);
  }
});

test('the retired capability keeps its definition, so it can be removed from a device', () => {
  // Homey validates a device's WHOLE capability array on every remove, so an id with no definition
  // fails the very `removeCapability` that would clear it — see `adoptLiveVideo`. The file stays
  // until no install can still be carrying one.
  const file = `.homeycompose/capabilities/${LIVE_VIDEO}.json`;
  assert.ok(existsSync(file), `${file} is gone — every device still carrying it is now stranded`);
  const def = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(def.values.map((v) => v.id), ['off', 'rtsp', 'local'], 'the frozen definition changed');
});

test('the detection reset time is installed only where something latches', () => {
  assert.ok(capsOf(['motion'], ['motion']).includes(DETECTION_CLEAR));
  // A device whose capability CAN detect but which reports no detection event does not latch, so it
  // has no duration to set.
  assert.ok(!capsOf(['motion'], []).includes(DETECTION_CLEAR));
  assert.ok(!capsOf(['vacuum_clean'], ['cleaningStarted']).includes(DETECTION_CLEAR));
});

test('a robot vacuum gets neither preference — the case that started this', () => {
  const vacuum = capsOf(['vacuum_clean', 'vacuum_dock', 'battery'], ['cleaningStarted', 'batteryLevel']);
  for (const id of PREFERENCE_IDS) assert.ok(!vacuum.includes(id), `a vacuum was given ${id}`);
});

test('every preference has a default, and it is one the capability can hold', () => {
  for (const id of PREFERENCE_IDS) {
    const value = PREFERENCE_DEFAULTS[id];
    assert.notEqual(value, undefined, `${id} has no default, so a fresh install reads null forever`);
    const def = PREFERENCE_CAPABILITIES[id];
    if (def.type === 'enum') {
      assert.ok(def.values.some((v) => v.id === value), `${id} defaults to ${value}, which is not one of its values`);
    } else {
      assert.ok(typeof value === 'number' && value >= def.min && value <= def.max, `${id} defaults outside its range`);
    }
  }
  assert.equal(PREFERENCE_DEFAULTS[DETECTION_CLEAR], DEFAULT_CLEAR_SECONDS);
});

test('the shipped live-video default is the one that costs this app no memory', () => {
  // `local` relays the stream through this process, which is ~30 MB of a Homey Pro's ~31 MB
  // discretionary budget. It must never be what a camera does without being asked.
  assert.equal(LIVE_VIDEO_DEFAULT, 'rtsp');
});

test('an unset or nonsense live-video value reads as the default, never as off', () => {
  // A camera silently losing its live tile because a value could not be parsed is a worse failure
  // than one that streams when it was asked not to.
  for (const raw of [null, undefined, '', 'nonsense', 0, {}]) assert.equal(liveVideoFrom(raw), LIVE_VIDEO_DEFAULT);
  for (const raw of ['off', 'rtsp', 'local']) assert.equal(liveVideoFrom(raw), raw);
});

test('a value from before the slider narrowed is still accepted', () => {
  // The setting allowed 1–3600 and the capability offers 5–300. The coercion still clamps the old
  // range rather than rejecting it, so a device carrying an old value keeps working.
  assert.equal(clearSecondsFrom(3600), 3600);
  assert.equal(clearSecondsFrom(1), 1);
});

test('every preference is generated as a capability file Homey can read', () => {
  for (const id of PREFERENCE_IDS) {
    const file = `.homeycompose/capabilities/${id}.json`;
    assert.ok(existsSync(file), `${file} is missing — run \`npm run gen:capabilities\``);
    // `icon` is added by a pass in the generator rather than declared here, so it is compared
    // against the mapping that produced it and the rest against the source table.
    const { icon, ...json } = JSON.parse(readFileSync(file, 'utf8'));
    assert.deepEqual(json, PREFERENCE_CAPABILITIES[id], `${file} has drifted from lib/preferences.ts`);
    assert.equal(icon, capabilityIconFor(id), `${id} has the wrong glyph`);
    // The explanation the driver setting used to carry has to survive the move, or the choice with a
    // real memory cost behind it becomes one a person has to guess at.
    assert.ok(json.desc?.en, `${id} lost its description`);
    assert.equal(json.insights, false, `${id} is a preference, not a reading — keep it out of Insights`);
  }
});

test('no driver still declares a setting a preference replaced', () => {
  // The failure this pins: leaving the row behind means two controls for one thing, and the settings
  // one would silently do nothing. Live video is NOT in this list — it went the other way, and the
  // test above is what holds it to the two tiles that should have it.
  const ids = (settings) => {
    const out = [];
    const walk = (rows) => {
      for (const row of rows ?? []) {
        if (row.type === 'group') walk(row.children);
        else out.push(row.id);
      }
    };
    walk(settings);
    return out;
  };
  for (const driver of TILES) {
    const manifest = JSON.parse(readFileSync(`drivers/${driver}/driver.compose.json`, 'utf8'));
    const rows = ids(manifest.settings);
    for (const gone of ['detectionClearSeconds']) {
      assert.ok(!rows.includes(gone), `drivers/${driver} still declares the "${gone}" setting`);
    }
  }
});


test('the RTSP address stays a setting and never becomes a capability', () => {
  // It embeds the camera's credentials. A tile sensor would put a secret on screen and a permanent
  // time-series of it into Insights, which is why this one could not move with the others.
  assert.ok(WITHHELD.has('rtsp.rtspUrl'));
  assert.ok(!PREFERENCE_IDS.some((id) => id.includes('rtsp')));
  for (const tile of ['camera', 'doorbell']) {
    const manifest = JSON.parse(readFileSync(`drivers/${tile}/driver.compose.json`, 'utf8'));
    assert.ok(JSON.stringify(manifest.settings).includes('rtspUrl'), `drivers/${tile} lost the RTSP address`);
  }
});
