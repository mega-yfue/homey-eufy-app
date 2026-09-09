import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodeStill } from '../lib/ffmpeg.js';

/**
 * The decode, against a real `ffmpeg` and a real keyframe.
 *
 * Skipped unless one has been fetched — `lib/ffmpeg.ts` caches into `/userdata/bin`, which exists on a
 * Homey and not in CI, and this suite must not download 57 MB to run. `FFMPEG_PATH` points it at a
 * local build. What it pins is the part a unit test can actually get wrong: that the bytes coming back
 * are a JPEG, that its declared geometry is read from the file rather than recomputed, and that the
 * downscale bound is respected.
 */
const binary = process.env.FFMPEG_PATH;
const keyframe = readFileSync(join(new URL('.', import.meta.url).pathname, 'fixtures/hevc-1080p-keyframe.h265'));

test.skipIf(!binary)('decodes a 1080p H.265 access unit to a bounded JPEG', async () => {
  const still = await decodeStill(binary!, keyframe, 1280);

  assert.ok(still, 'the keyframe decoded to nothing');
  assert.deepEqual([...still.jpeg.subarray(0, 2)], [0xff, 0xd8], 'not a JPEG');
  assert.equal(still.width, 1280, 'a 1920-wide picture is bounded to the maximum');
  assert.equal(still.height, 720, 'and the height follows the aspect ratio, read from the SOF');
  assert.ok(still.jpeg.length < 512 * 1024, `${still.jpeg.length} bytes is not a still`);
});

test.skipIf(!binary)('answers undefined for bytes that are not a picture', async () => {
  assert.equal(await decodeStill(binary!, Buffer.alloc(64), 1280), undefined);
});
