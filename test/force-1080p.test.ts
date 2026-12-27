import { test } from 'vitest';
import assert from 'node:assert/strict';
import { force1080p } from '../lib/force-1080p.js';

function setup(quality: number | undefined, write: () => Promise<unknown> = async () => undefined) {
  const calls: string[] = [];
  const rtsp = { publish: async () => void calls.push('publish'), withdraw: async () => void calls.push('withdraw') };
  const camera = { streamingQuality: quality, setStreamingQuality: (v: number) => (calls.push(`quality ${v}`), write()) };
  return { calls, forced: force1080p(rtsp, () => camera, () => undefined, 20) };
}

test('1080p is asked for before the publish and again after it', async () => {
  const { calls, forced } = setup(4);
  await forced.publish();
  assert.deepEqual(calls, ['quality 2', 'publish', 'quality 2']);
});

test('a write that fails or never answers does not stop the publish', async () => {
  for (const write of [() => Promise.reject(new Error('no')), () => new Promise(() => undefined)]) {
    const { calls, forced } = setup(2, write);
    await forced.publish();
    assert.ok(calls.includes('publish'));
  }
});

test('a camera set to anything but 1080p or 4K keeps its setting', async () => {
  for (const quality of [0, 6, 9, undefined]) {
    const { calls, forced } = setup(quality);
    await forced.publish();
    assert.deepEqual(calls, ['publish']);
  }
});
