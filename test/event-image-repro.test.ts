import { test } from 'vitest';
import assert from 'node:assert/strict';
import { reproConfigFrom, reproTargets, runRepro, variantJpeg } from '../lib/event-image-repro.js';
import { isBoundedJpeg } from '../lib/last-good-image.js';
import { PLACEHOLDER_UNAVAILABLE_JPEG } from '../lib/placeholder-image.js';

test('no device named, no run — an env.json without the key changes nothing', () => {
  assert.equal(reproConfigFrom(undefined), undefined);
  assert.equal(reproConfigFrom({}), undefined);
  assert.equal(reproConfigFrom({ EUFY_REPRO_EVENT_IMAGE: '  ' }), undefined);
});

test('a named device runs with the defaults, and an unreadable count keeps its default', () => {
  assert.deepEqual(reproConfigFrom({ EUFY_REPRO_EVENT_IMAGE: 'Doorbell' }), {
    target: 'Doorbell',
    rounds: 20,
    intervalMs: 30_000,
    settleMs: 300_000,
    update: true,
  });
  const config = reproConfigFrom({
    EUFY_REPRO_EVENT_IMAGE: 'Doorbell',
    EUFY_REPRO_ROUNDS: 'twenty',
    EUFY_REPRO_INTERVAL_S: '0',
    EUFY_REPRO_SETTLE_S: '0',
    EUFY_REPRO_UPDATE: 'FALSE',
  });
  assert.equal(config?.rounds, 20);
  assert.equal(config?.intervalMs, 30_000);
  assert.equal(config?.settleMs, 0);
  assert.equal(config?.update, false);
});

test('a run targets by Homey name or serial, ignoring case', () => {
  const config = reproConfigFrom({ EUFY_REPRO_EVENT_IMAGE: 'doorbell' })!;
  assert.ok(reproTargets(config, 'Doorbell', 'T8000P0000000000'));
  assert.ok(reproTargets({ ...config, target: 't8000p0000000000' }, 'Garage', 'T8000P0000000000'));
  assert.ok(!reproTargets(config, 'Garage', 'T8000P0000000000'));
});

test('each round is a new, distinct JPEG the app would serve, the size of its base plus a comment', () => {
  const a = variantJpeg(PLACEHOLDER_UNAVAILABLE_JPEG, 1);
  const b = variantJpeg(PLACEHOLDER_UNAVAILABLE_JPEG, 2);
  assert.ok(isBoundedJpeg(a) && isBoundedJpeg(b));
  assert.notDeepEqual(a, b);
  const base = Buffer.from(PLACEHOLDER_UNAVAILABLE_JPEG);
  variantJpeg(PLACEHOLDER_UNAVAILABLE_JPEG, 3).fill(0);
  assert.deepEqual(PLACEHOLDER_UNAVAILABLE_JPEG, base);
  assert.deepEqual([...a.subarray(0, 4)], [0xff, 0xd8, 0xff, 0xfe]);
  const length = a.readUInt16BE(4);
  assert.equal(a.subarray(6, 4 + length).toString('ascii'), 'eufy-repro 1');
  assert.deepEqual(a.subarray(4 + length), PLACEHOLDER_UNAVAILABLE_JPEG.subarray(2));
});

test('a run marks a baseline, every round and a tail, and sleeps between rounds only', async () => {
  const events: string[] = [];
  await runRepro(
    { target: 'x', rounds: 3, intervalMs: 1000, settleMs: 5000, update: true },
    {
      fire: async (round) => void events.push(`fire ${round}`),
      sleep: async (ms) => void events.push(`sleep ${ms}`),
      mark: (line) => events.push(line.startsWith('start') ? 'start' : line),
    },
  );
  assert.deepEqual(events, [
    'start',
    'sleep 5000',
    'baseline',
    'fire 1',
    'round 1/3',
    'sleep 1000',
    'fire 2',
    'round 2/3',
    'sleep 1000',
    'fire 3',
    'round 3/3',
    'sleep 5000',
    'tail',
    'done',
  ]);
});
