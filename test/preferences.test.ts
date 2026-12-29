import { test } from 'vitest';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { capabilitiesFor, WITHHELD } from '../lib/capability-map.js';
import { DEFAULT_CLEAR_SECONDS, clearSecondsFrom } from '../lib/detection.js';
import {
  ALWAYS_ON_SETTING,
  DETECTION_CLEAR_SETTING,
  EVENT_IMAGE_WAIT_SETTING,
  LIVE_VIDEO_RESTART_SETTING,
  LIVE_VIDEO_DEFAULT,
  LIVE_VIDEO_SETTING,
  RETIRED_PREFERENCES,
  liveVideoFrom,
  relayDefault,
  restartDefaultsOn,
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

/** Every setting id a driver declares, groups flattened. */
const rowsOf = (settings) => {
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

const driver = (tile) => JSON.parse(readFileSync(`drivers/${tile}/driver.compose.json`, 'utf8'));

test('the app’s own preferences are settings, and nothing installs them as capabilities', () => {
  // Both gates selected a WHOLE tile — `camera` is a codec baseline, and every device on the camera,
  // doorbell and sensor tiles carries a detection alarm — so the per-device question they were made
  // capabilities to ask was never actually being asked. A static row reaches the same devices and,
  // unlike a runtime add, cannot fail to appear.
  const everywhere = capsOf(['camera', 'rtsp', 'motion'], ['motion']);
  for (const capability of Object.values(RETIRED_PREFERENCES)) {
    assert.ok(!everywhere.includes(capability), `${capability} is still being installed`);
  }
});

test('each preference is declared on exactly the tiles whose devices have it', () => {
  const wanted = {
    [LIVE_VIDEO_SETTING]: ['camera', 'doorbell'],
    [DETECTION_CLEAR_SETTING]: ['camera', 'doorbell', 'sensor'],
    [EVENT_IMAGE_WAIT_SETTING]: ['camera', 'doorbell'],
    [ALWAYS_ON_SETTING]: ['camera', 'doorbell'],
    [LIVE_VIDEO_RESTART_SETTING]: ['camera', 'doorbell'],
  };
  for (const [setting, tiles] of Object.entries(wanted)) {
    for (const tile of TILES) {
      const declared = rowsOf(driver(tile).settings).includes(setting);
      assert.equal(declared, tiles.includes(tile), `drivers/${tile}: "${setting}" declared=${declared}`);
    }
  }
});

test('a driver that declares its own settings restates the shared ones', () => {
  // Homey Compose REPLACES the template's `settings` with a local array rather than merging them, so
  // a driver that adds a row of its own has to carry the identity rows too or they vanish from it.
  for (const tile of TILES) {
    const rows = rowsOf(driver(tile).settings);
    if (!rows.length) continue;
    for (const shared of ['deviceSn', 'deviceModel', 'stationSn', 'linkedAccount']) {
      assert.ok(rows.includes(shared), `drivers/${tile} declares settings but dropped "${shared}"`);
    }
  }
});

test('every retired preference keeps its definition, so it can be removed from a device', () => {
  // Homey validates a device's WHOLE capability array on every remove, so an id with no definition
  // fails the very `removeCapability` that would clear it — see `adoptPreferences`. The files stay
  // until no install can still be carrying one.
  for (const capability of Object.values(RETIRED_PREFERENCES)) {
    const file = `.homeycompose/capabilities/${capability}.json`;
    assert.ok(existsSync(file), `${file} is gone — every device still carrying it is now stranded`);
  }
});

test('the migration names a real setting for every capability it retires', () => {
  // The pairing IS the migration: a typo on either side silently drops somebody's choice.
  for (const [setting, capability] of Object.entries(RETIRED_PREFERENCES)) {
    assert.match(capability, /^eufy_/, `${capability} is not a capability id`);
    const declaredSomewhere = TILES.some((tile) => rowsOf(driver(tile).settings).includes(setting));
    assert.ok(declaredSomewhere, `${capability} migrates to "${setting}", which no driver declares`);
  }
});

test('the shipped live-video default is the one that costs this app no memory', () => {
  // `local` relays the stream through this process, which is ~30 MB of a Homey Pro's ~31 MB
  // discretionary budget. It must never be what a camera does without being asked.
  assert.equal(LIVE_VIDEO_DEFAULT, 'rtsp');
  for (const tile of ['camera', 'doorbell']) {
    const rows = driver(tile).settings;
    const row = JSON.parse(JSON.stringify(rows)).flatMap((g) => g.children ?? [g]).find((r) => r.id === LIVE_VIDEO_SETTING);
    assert.equal(row.value, LIVE_VIDEO_DEFAULT, `drivers/${tile} ships a different live-video default`);
  }
});

test('an unset or nonsense live-video value reads as the default, never as off', () => {
  // A camera silently losing its live tile because a value could not be parsed is a worse failure
  // than one that streams when it was asked not to.
  for (const raw of [null, undefined, '', 'nonsense', 0, {}]) assert.equal(liveVideoFrom(raw), LIVE_VIDEO_DEFAULT);
  for (const raw of ['off', 'rtsp', 'local', 'relay']) assert.equal(liveVideoFrom(raw), raw);
});

test('waiting for the Event image ships off, so a detection fires its Flows at once', () => {
  for (const tile of ['camera', 'doorbell']) {
    const row = driver(tile).settings.find((r) => r.id === EVENT_IMAGE_WAIT_SETTING);
    assert.equal(row?.type, 'checkbox');
    assert.equal(row?.value, false);
  }
});

test('restarting a stream past the camera\'s limit ships off, so the camera\'s battery limit holds', () => {
  for (const tile of ['camera', 'doorbell']) {
    const row = driver(tile).settings.flatMap((g) => g.children ?? [g]).find((r) => r.id === LIVE_VIDEO_RESTART_SETTING);
    assert.equal(row?.type, 'checkbox');
    assert.equal(row?.value, false);
  }
});

test('the detection latch accepts everything its row can hold', () => {
  const row = driver('sensor').settings.find((r) => r.id === DETECTION_CLEAR_SETTING);
  assert.equal(row.value, DEFAULT_CLEAR_SECONDS, 'the shipped value is not the code’s default');
  assert.equal(clearSecondsFrom(row.min), row.min);
  assert.equal(clearSecondsFrom(row.max), row.max);
  assert.equal(clearSecondsFrom(undefined), DEFAULT_CLEAR_SECONDS);
});

test('the RTSP address stays a setting and never becomes a capability', () => {
  // It embeds the camera's credentials. A tile sensor would put a secret on screen and a permanent
  // time-series of it into Insights, which is why this one could never move at all.
  assert.ok(WITHHELD.has('rtsp.rtspUrl'));
  for (const tile of ['camera', 'doorbell']) {
    assert.ok(rowsOf(driver(tile).settings).includes('rtspUrl'), `drivers/${tile} lost the RTSP address`);
  }
});

test('restarting past the limit defaults on once, and only for a camera with no battery', () => {
  // The limit protects a battery. A mains camera whose view ends there just freezes for whoever is
  // still watching — and once the default has been applied, switching it off must hold.
  assert.equal(restartDefaultsOn({ battery: false, defaulted: false }), true);
  assert.equal(restartDefaultsOn({ battery: false, defaulted: true }), false);
  assert.equal(restartDefaultsOn({ battery: true, defaulted: false }), false);
  for (const tile of ['camera', 'doorbell']) {
    const row = driver(tile).settings.flatMap((g) => g.children ?? [g]).find((r) => r.id === LIVE_VIDEO_RESTART_SETTING);
    assert.equal(row.value, false, `drivers/${tile}: a battery camera must not restart unasked`);
  }
});

test('a camera without RTSP is moved to the relay, and back when it reports RTSP after all', () => {
  const none = { choice: 'rtsp', hasRtsp: false, canRelay: true, chosenBy: undefined };
  assert.equal(relayDefault(none), 'relay');
  assert.equal(relayDefault({ ...none, canRelay: false }), undefined);
  assert.equal(relayDefault({ ...none, hasRtsp: true }), undefined);
  const moved = { ...none, choice: 'relay', chosenBy: 'app' };
  assert.equal(relayDefault(moved), undefined);
  assert.equal(relayDefault({ ...moved, hasRtsp: true }), 'rtsp');
});

test('a choice someone made about live video is never overruled', () => {
  for (const hasRtsp of [true, false]) {
    for (const choice of ['off', 'rtsp', 'local', 'relay']) {
      assert.equal(relayDefault({ choice, hasRtsp, canRelay: true, chosenBy: 'owner' }), undefined);
      if (choice === 'rtsp') continue;
      assert.equal(relayDefault({ choice, hasRtsp, canRelay: true, chosenBy: undefined }), undefined);
    }
  }
});
