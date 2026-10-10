import { test } from 'vitest';
import assert from 'node:assert/strict';
import { LockPushEvent } from '@mega-yfue/eufy-sdk';
import { ActivityLog, MERGE_WINDOW_MS, activityKind } from '../lib/activity.js';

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
