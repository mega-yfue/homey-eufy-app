import { test } from 'vitest';
import assert from 'node:assert/strict';
import { LockPushEvent } from '@mega-yfue/eufy-sdk';
import { ActivityLog, MERGE_WINDOW_MS, activityKind, incidents, type ActivityEntry } from '../lib/activity.js';

const SN = 'T8000P0000000000';
const OTHER = 'T8000P0000000001';

function clocked() {
  let now = 1_000_000;
  const log = new ActivityLog({ capacity: 3, now: () => now });
  return { log, advance: (ms: number) => (now += ms) };
}

test('a detection is recorded under the name it is presented as', () => {
  assert.equal(activityKind('motion', {}), 'motion');
  assert.equal(activityKind('doorbellPress', {}), 'doorbellPress');
  // The HB3 pet id folds into the one Pet detection the vendor app shows.
  assert.equal(activityKind('dogDetected', { kind: 'lick' }), 'petDetection');
});

test('only the transition a person would call something happening is recorded', () => {
  assert.equal(activityKind('lockState', { eventType: LockPushEvent.APP_LOCK }), 'locked');
  assert.equal(activityKind('lockState', { eventType: LockPushEvent.FINGERPRINT_UNLOCK }), 'unlocked');
  // A lock event with no direction says nothing about the bolt.
  assert.equal(activityKind('lockState', { eventType: 9999 }), undefined);
  assert.equal(activityKind('alarm', { phase: 'triggered' }), 'alarm');
  assert.equal(activityKind('alarm', { phase: 'delayed' }), undefined);
  assert.equal(activityKind('contactState', { open: true }), 'opened');
  assert.equal(activityKind('contactState', { open: false }), undefined);
  assert.equal(activityKind('batteryAlert', { state: 'low' }), 'batteryLow');
  assert.equal(activityKind('batteryAlert', { state: 'full' }), undefined);
  assert.equal(activityKind('propertyChanged', { property: 'enabled' }), undefined);
  assert.equal(activityKind('lockState', undefined), undefined);
});

test('the record is newest first and bounded', () => {
  const { log, advance } = clocked();
  for (const kind of ['motion', 'doorbellPress', 'packageDelivered', 'personDetected']) {
    log.record({ sn: SN, name: 'Door', tile: 'doorbell', kind });
    advance(1000);
  }
  assert.deepEqual(
    log.recent().map((e) => e.kind),
    ['personDetected', 'packageDelivered', 'doorbellPress'],
  );
  assert.equal(log.recent(1).length, 1);
  assert.equal(log.recent(0).length, 0);
});

test('a repeat inside the window is merged into its row, which moves to the top', () => {
  const { log, advance } = clocked();
  log.record({ sn: SN, name: 'Drive', tile: 'camera', kind: 'motion' });
  advance(5000);
  log.record({ sn: OTHER, name: 'Garden', tile: 'camera', kind: 'motion' });
  advance(5000);
  log.record({ sn: SN, name: 'Drive', tile: 'camera', kind: 'motion' });
  const [top, next] = log.recent();
  assert.equal(log.recent().length, 2);
  assert.equal(top?.sn, SN);
  assert.equal(top?.count, 2);
  assert.equal(next?.sn, OTHER);
});

test('a repeat after the window is a new occurrence', () => {
  const { log, advance } = clocked();
  log.record({ sn: SN, name: 'Drive', tile: 'camera', kind: 'motion' });
  advance(MERGE_WINDOW_MS + 1);
  log.record({ sn: SN, name: 'Drive', tile: 'camera', kind: 'motion' });
  assert.deepEqual(log.recent().map((e) => e.count), [1, 1]);
});

test('a reader cannot change the record through what it was handed', () => {
  const { log } = clocked();
  log.record({ sn: SN, name: 'Drive', tile: 'camera', kind: 'motion' });
  log.recent()[0]!.count = 99;
  assert.equal(log.recent()[0]?.count, 1);
});

function entry(sn: string, kind: string, firstAt: number, at = firstAt, count = 1): ActivityEntry {
  return { sn, name: sn, tile: 'camera', kind, firstAt, at, count };
}

test('reports close together across devices are one linked incident', () => {
  const found = incidents([
    entry('drive', 'vehicleDetected', 0),
    entry('porch', 'personDetected', 40_000, 70_000, 3),
    entry('bell', 'doorbellPress', 150_000),
    entry('garden', 'petDetection', 1_000_000),
  ]);
  assert.equal(found.length, 2);
  const [newest, linked] = found;
  assert.deepEqual(newest?.devices.map((d) => d.sn), ['garden']);
  assert.equal(newest?.linked, false);
  // The porch row's merged span (40 s to 70 s) is what keeps the doorbell at 150 s inside the gap.
  assert.deepEqual(linked?.devices.map((d) => d.sn), ['drive', 'porch', 'bell']);
  assert.deepEqual(linked?.kinds, ['vehicleDetected', 'personDetected', 'doorbellPress']);
  assert.equal(linked?.count, 5);
  assert.equal(linked?.start, 0);
  assert.equal(linked?.end, 150_000);
  assert.equal(linked?.linked, true);
});

test('a gap longer than the window starts a new incident, and a low battery joins none', () => {
  const found = incidents([entry('a', 'motion', 0), entry('b', 'batteryLow', 30_000), entry('b', 'motion', 200_000)], 120_000);
  assert.equal(found.length, 2);
  assert.ok(found.every((i) => !i.kinds.includes('batteryLow')));
  assert.equal(incidents([entry('a', 'motion', 0), entry('b', 'motion', 200_000)], 300_000).length, 1);
});

test('the record stamps when a merged row first happened', () => {
  let now = 1000;
  const log = new ActivityLog({ now: () => now });
  log.record({ sn: 'a', name: 'A', tile: 'camera', kind: 'motion' });
  now = 21_000;
  log.record({ sn: 'a', name: 'A', tile: 'camera', kind: 'motion' });
  assert.deepEqual([log.recent()[0]?.firstAt, log.recent()[0]?.at], [1000, 21_000]);
});
