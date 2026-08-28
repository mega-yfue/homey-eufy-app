import { test } from 'vitest';
import assert from 'node:assert/strict';
import {
  AlarmLatch,
  DETECTION_ALARMS,
  DETECTION_ALARM_IDS,
  DETECTION_CAPABILITIES,
  alarmIdsFor,
  alarmIdsForEvents,
  clearSecondsFrom,
  DEFAULT_CLEAR_SECONDS,
} from '../lib/detection.js';
import { DETECTION_EVENTS } from '../lib/flow.js';

/** A device that records what was written to it. */
function fakeDevice(clearSeconds = 0.05) {
  const writes: [string, boolean][] = [];
  const state = new Map<string, boolean>();
  const latch = new AlarmLatch({
    async set(id, value) {
      writes.push([id, value]);
      state.set(id, value);
    },
    has: () => true,
    clearSeconds: () => clearSeconds,
  });
  return { latch, writes, state };
}

const settle = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

test('every custom detection capability has a title, and every title a detection', () => {
  const used = new Set(DETECTION_ALARMS.flatMap((a) => a.ids).filter((id) => id !== 'alarm_motion'));
  assert.deepEqual([...used].sort(), Object.keys(DETECTION_CAPABILITIES).sort());
});

test('a detection with a capability is one the Flow layer also knows about', () => {
  // The two lists are allowed to differ — doorbellPress is a trigger with no sensor — but a
  // capability for an event no trigger fires would be a detection nothing can ever set.
  for (const alarm of DETECTION_ALARMS) {
    assert.ok(DETECTION_EVENTS.includes(alarm.event), `${alarm.event} is not a detection event`);
  }
});

test('motion and person both mean motion, and person also means person', () => {
  assert.deepEqual(alarmIdsFor('motion'), ['alarm_motion']);
  assert.deepEqual(alarmIdsFor('personDetected'), ['alarm_motion', 'eufy_detect_person']);
  assert.deepEqual(alarmIdsFor('doorbellPress'), []);
  assert.deepEqual(alarmIdsFor('batteryLevel'), []);
});

test('a device gets one capability per detection it emits, and no duplicates', () => {
  assert.deepEqual(alarmIdsForEvents(['motion', 'personDetected', 'petDetection']), [
    'alarm_motion',
    'eufy_detect_person',
    'eufy_detect_pet',
  ]);
  assert.deepEqual(alarmIdsForEvents(['batteryLevel', 'lockState']), []);
});

test('a detection sets its capability, then clears itself', async () => {
  const dev = fakeDevice();
  dev.latch.trip('vehicleDetected');
  assert.deepEqual(dev.writes, [['eufy_detect_vehicle', true]]);
  assert.deepEqual(dev.latch.held, ['eufy_detect_vehicle']);

  await settle(120);
  assert.deepEqual(dev.writes, [
    ['eufy_detect_vehicle', true],
    ['eufy_detect_vehicle', false],
  ]);
  assert.deepEqual(dev.latch.held, []);
});

test('a camera detecting repeatedly stays on, and clears once at the end', async () => {
  const dev = fakeDevice();
  dev.latch.trip('motion');
  await settle(30);
  dev.latch.trip('motion');
  await settle(30);
  dev.latch.trip('motion');
  // Three trips inside one clear window: still exactly one `true`, and no `false` yet.
  assert.deepEqual(dev.writes.filter(([, v]) => v === false), []);

  await settle(120);
  assert.equal(dev.writes.filter(([, v]) => v === false).length, 1);
  assert.equal(dev.state.get('alarm_motion'), false);
});

test('a capability the device does not have is not written', () => {
  const writes: string[] = [];
  const latch = new AlarmLatch({
    async set(id) {
      writes.push(id);
    },
    has: (id) => id !== 'eufy_detect_person',
    clearSeconds: () => 1,
  });
  latch.trip('personDetected');
  assert.deepEqual(writes, ['alarm_motion']);
  latch.dispose();
});

test('disposing puts the alarms down and disarms the timers', async () => {
  const dev = fakeDevice(60);
  dev.latch.trip('cryingDetected');
  dev.latch.dispose();

  assert.deepEqual(dev.writes, [
    ['eufy_detect_crying', true],
    ['eufy_detect_crying', false],
  ]);
  assert.deepEqual(dev.latch.held, []);
  // Nothing fires later against a device that is gone.
  await settle(50);
  assert.equal(dev.writes.length, 2);
});

test('the clear time is read per detection, so a settings change applies at once', async () => {
  let seconds = 60;
  const writes: [string, boolean][] = [];
  const latch = new AlarmLatch({
    async set(id, value) {
      writes.push([id, value]);
    },
    has: () => true,
    clearSeconds: () => seconds,
  });

  latch.trip('soundDetected');
  seconds = 0.05; // the user edits the setting
  latch.trip('soundDetected'); // the next detection uses the new window
  await settle(120);

  assert.deepEqual(writes.at(-1), ['eufy_detect_sound', false]);
  latch.dispose();
});

test('a nonsense setting falls back or clamps rather than breaking the device', () => {
  assert.equal(clearSecondsFrom(undefined), DEFAULT_CLEAR_SECONDS);
  assert.equal(clearSecondsFrom('not a number'), DEFAULT_CLEAR_SECONDS);
  assert.equal(clearSecondsFrom(0), 1);
  assert.equal(clearSecondsFrom(-5), 1);
  assert.equal(clearSecondsFrom(99_999), 3600);
  assert.equal(clearSecondsFrom('45'), 45);
  assert.equal(clearSecondsFrom(12.6), 13);
});

test('every alarm id is one a restart-reset would know to clear', () => {
  // `resetDetections` walks DETECTION_ALARM_IDS; a capability missing from it would be one that
  // could survive a restart stuck on, with no timer left alive to clear it.
  for (const alarm of DETECTION_ALARMS) {
    for (const id of alarm.ids) assert.ok(DETECTION_ALARM_IDS.includes(id), id);
  }
  assert.equal(new Set(DETECTION_ALARM_IDS).size, DETECTION_ALARM_IDS.length, 'no duplicates');
});
