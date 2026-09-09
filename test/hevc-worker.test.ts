import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * What the snapshot tests take the thread out of: that the worker really does decode AND encode, and
 * really does give the memory back.
 *
 * This drives the SHIPPING module — `.homeybuild/lib/hevc.js` and the `hevc-worker.js` beside it —
 * rather than a hand-written stand-in, because the two things worth testing here are precisely the ones
 * a stand-in would fake: that `new URL('./hevc-worker.js', import.meta.url)` resolves in a build, and
 * that terminating the thread takes the WASM heap with it. It is skipped in an unbuilt tree.
 */
const HERE = new URL('.', import.meta.url).pathname;
const KEYFRAME = readFileSync(join(HERE, 'fixtures/hevc-1080p-keyframe.h265'));
const rss = () => Math.round((Number(readFileSync('/proc/self/statm', 'utf8').split(' ')[1]) * 4096) / 1048576);

const built = join(HERE, '..', '.homeybuild', 'lib', 'hevc.js');
const haveBuild = (() => {
  try {
    readFileSync(built);
    return true;
  } catch {
    return false;
  }
})();

type Built = typeof import('../lib/hevc.js');
const load = async (): Promise<Built> => (await import(pathToFileURL(built).href)) as Built;

/** One capture, exactly as the app does it: open, feed one access unit, destroy. */
const captureInWorker = async (hevc: Built) => {
  const decoder = hevc.openHevcDecoderInWorker();
  try {
    return await decoder.decode(KEYFRAME);
  } finally {
    await decoder.destroy();
  }
};

test.skipIf(!haveBuild)('the worker answers a JPEG, not planes', async () => {
  const hevc = await load();
  const still = await captureInWorker(hevc);

  assert.ok(still, 'the keyframe decoded to nothing');
  // 1920x1080 stepped by 2 — the memory bound in lib/still.ts, applied inside the worker.
  assert.equal(still.width, 960);
  assert.equal(still.height, 540);
  assert.deepEqual([...still.jpeg.subarray(0, 2)], [0xff, 0xd8], 'not a JPEG');
  // The point of encoding in the worker: what crosses the thread boundary is tens of KB, not the ~6 MB
  // of planes the decoder produced.
  assert.ok(still.jpeg.length < 512 * 1024, `${still.jpeg.length} bytes crossed back`);
});

test.skipIf(!haveBuild)('repeated captures settle — the memory comes back when the worker is terminated', async () => {
  const hevc = await load();
  // Three to warm the allocator, then measure across three more. In-process this climbs by ~25 MB a
  // capture and does not stop; the assertion is that terminating a worker takes that away, not that
  // the number is any particular size.
  for (let i = 0; i < 3; i++) await captureInWorker(hevc);
  await new Promise((r) => setTimeout(r, 300));
  const settled = rss();
  for (let i = 0; i < 3; i++) await captureInWorker(hevc);
  await new Promise((r) => setTimeout(r, 300));
  const after3 = rss();

  assert.ok(
    after3 - settled < 15,
    `three more captures grew RSS by ${after3 - settled} MB (${settled} → ${after3}); in-process this is ~25 MB each and unbounded`,
  );
});
