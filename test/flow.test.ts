import { test } from 'vitest';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { CAPABILITY_MODULES } from '@mega-yfue/eufy-sdk';
import {
  DETECTION_EVENTS, EVENT_TITLES, anyDetectionIdFor, humanise, isDetection, titleFor, triggerIdFor,
} from '../lib/flow.js';
import { TILES, TILE_CAPABILITIES } from '../lib/routing.js';

/** Every event any SDK capability emits. */
const allEvents = [
  ...new Set(
    Object.values(CAPABILITY_MODULES).flatMap((m) => (m.events ?? []).map((e) => e.emit).filter(Boolean)),
  ),
] as string[];

test('card ids are namespaced by tile, because Homey requires them unique app-wide', () => {
  assert.equal(triggerIdFor('camera', 'personDetected'), 'eufy_camera_person_detected');
  assert.notEqual(triggerIdFor('camera', 'batteryAlert'), triggerIdFor('lock', 'batteryAlert'));
});

test('card ids are valid Homey identifiers', () => {
  for (const tile of TILES) {
    for (const event of allEvents) assert.match(triggerIdFor(tile, event), /^[a-z0-9_]+$/);
    assert.match(anyDetectionIdFor(tile), /^[a-z0-9_]+$/);
  }
});

test('no two events collide on one id within a tile', () => {
  for (const tile of TILES) {
    const ids = allEvents.map((e) => triggerIdFor(tile, e));
    assert.equal(new Set(ids).size, ids.length, `collision in ${tile}`);
    assert.ok(!ids.includes(anyDetectionIdFor(tile)), 'an event collides with the generic card');
  }
});

test('every SDK event has a hand-written title', () => {
  // A missing one still gets a card, but reads worse. This is the nudge to write it.
  const missing = allEvents.filter((e) => !EVENT_TITLES[e]);
  assert.deepEqual(missing, [], `events with no title: ${missing.join(', ')}`);
});

test('an unknown event still gets readable copy rather than a raw name', () => {
  assert.equal(titleFor('someFutureThing'), 'Some future thing');
  assert.equal(humanise('packageDelivered'), 'Package delivered');
});

test('detections are detections, and state changes are not', () => {
  for (const e of ['motion', 'personDetected', 'doorbellPress', 'packageTaken']) {
    assert.ok(isDetection(e), `${e} should be a detection`);
  }
  // "Something was detected" must not fire because a number moved.
  for (const e of ['batteryLevel', 'lockState', 'armingModeChanged', 'cameraEnabled', 'contactState']) {
    assert.ok(!isDetection(e), `${e} should not be a detection`);
  }
});

test('every detection event is one the SDK actually emits', () => {
  for (const e of DETECTION_EVENTS) assert.ok(allEvents.includes(e), `${e} is not emitted by any capability`);
});

test('every SDK event is reachable from at least one tile', () => {
  // The scope table is hand-written; this is what stops an event becoming unreachable from Flows.
  const reachable = new Set<string>();
  for (const tile of TILES) {
    for (const cap of TILE_CAPABILITIES[tile]) {
      for (const e of (CAPABILITY_MODULES[cap]?.events ?? []).map((x) => x.emit)) if (e) reachable.add(e);
    }
  }
  for (const e of allEvents) assert.ok(reachable.has(e), `no tile can fire "${e}"`);
});

test('the generated cards match the generator', () => {
  execSync('npx tsx tools/gen-flow.ts --check');
});

test('generated cards are well-formed and match their tile', () => {
  for (const tile of TILES) {
    const file = `drivers/${tile}/driver.flow.compose.json`;
    if (!existsSync(file)) continue;
    const { triggers } = JSON.parse(readFileSync(file, 'utf8')) as {
      triggers: { id: string; title: { en: string }; tokens?: { name: string }[] }[];
    };
    assert.ok(triggers.length > 0, `${tile} has an empty card file`);
    for (const card of triggers) {
      assert.ok(card.id.startsWith(`eufy_${tile}_`), `${card.id} is not namespaced to ${tile}`);
      assert.ok(card.title.en, `${card.id} has no title`);
    }
    const generic = triggers.find((c) => c.id === anyDetectionIdFor(tile));
    if (generic) assert.deepEqual(generic.tokens?.map((t) => t.name), ['type']);
  }
});

test('a tile whose devices detect nothing gets no generic card', () => {
  // A lock has no detections, so "anything was detected" would be a card that can never fire.
  const lock = JSON.parse(readFileSync('drivers/lock/driver.flow.compose.json', 'utf8')) as {
    triggers: { id: string }[];
  };
  assert.ok(!lock.triggers.some((c) => c.id === anyDetectionIdFor('lock')));
});

test('the doorbell tile carries the doorbell press and the camera tile does not', () => {
  const read = (tile: string) =>
    (JSON.parse(readFileSync(`drivers/${tile}/driver.flow.compose.json`, 'utf8')) as { triggers: { id: string }[] })
      .triggers.map((c) => c.id);
  assert.ok(read('doorbell').includes(triggerIdFor('doorbell', 'doorbellPress')));
  assert.ok(!read('camera').includes(triggerIdFor('camera', 'doorbellPress')));
});
