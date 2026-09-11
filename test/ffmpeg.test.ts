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

/**
 * `fixtures/high-cabac-keyframe.h264` is FULLY SYNTHETIC — one frame of `ffmpeg`'s own `testsrc2`
 * pattern, encoded `-profile:v high -coder 1`. No camera, no capture, nothing from anyone's account.
 * Regenerate with:
 *
 * ```
 * ffmpeg -f lavfi -i testsrc2=size=640x360:rate=1 -frames:v 1 \
 *   -c:v libx264 -profile:v high -coder 1 -f h264 test/fixtures/high-cabac-keyframe.h264
 * ```
 */
const keyframe = readFileSync(join(new URL('.', import.meta.url).pathname, 'fixtures/hevc-1080p-keyframe.h265'));

test.skipIf(!binary)('decodes a 1080p H.265 access unit to a bounded JPEG', async () => {
  const still = await decodeStill(binary!, keyframe, 1280, 'h265');

  assert.ok(still, 'the keyframe decoded to nothing');
  assert.deepEqual([...still.jpeg.subarray(0, 2)], [0xff, 0xd8], 'not a JPEG');
  assert.equal(still.width, 1280, 'a 1920-wide picture is bounded to the maximum');
  assert.equal(still.height, 720, 'and the height follows the aspect ratio, read from the SOF');
  assert.ok(still.jpeg.length < 512 * 1024, `${still.jpeg.length} bytes is not a still`);
});

test.skipIf(!binary)('crops to the picture, so a 1080p stream is not 1088 tall', async () => {
  // The bug this pins is a real one and it is not about any one decoder: 1080 is not a multiple of 16,
  // so a 1920x1080 stream is CODED as 1920x1088 and the eight extra rows are encoder padding the SPS
  // crop window says to drop. A decoder that hands back the macroblock-aligned buffer produces a JPEG
  // labelled 1088 tall with a band of padding at the bottom, which is what the in-process decoder did
  // (docs/investigations/in-process-decoders.md). `ffmpeg` replaced it and must not regress into it.
  //
  // The fixture is FULLY SYNTHETIC — one frame of `ffmpeg`'s own testsrc2, no camera and no capture —
  // because what it pins down is a geometry, not a picture. Regenerate with:
  //
  //   ffmpeg -f lavfi -i testsrc2=size=1920x1080:rate=1 -frames:v 1 \
  //     -c:v libx264 -profile:v baseline -f h264 test/fixtures/baseline-1080p-keyframe.h264
  //
  // Asked for a bound of 1920 so nothing is scaled: the only thing that can move the height here is
  // the crop. The 560x304 fixture beside it cannot catch this — both its dimensions are multiples of
  // 16, so the coded and display sizes coincide and a decoder that never crops looks correct.
  const full = readFileSync(join(new URL('.', import.meta.url).pathname, 'fixtures/baseline-1080p-keyframe.h264'));

  const still = await decodeStill(binary!, full, 1920, 'h264');
  assert.ok(still, 'a 1080p Baseline keyframe decoded to nothing');
  assert.equal(still.width, 1920);
  assert.equal(still.height, 1080, 'the picture, not the macroblock-aligned buffer');
});

test.skipIf(!binary)('answers undefined for bytes that are not a picture', async () => {
  assert.equal(await decodeStill(binary!, Buffer.alloc(64), 1280, 'h265'), undefined);
});

test.skipIf(!binary)('decodes the H.264 profiles the in-process decoders refuse', async () => {
  // Broadway is Constrained Baseline only, so a High-with-CABAC stream was a refusal — and this fleet
  // has cameras sending exactly that. The demuxer follows the codec, which is the whole of what makes
  // it work: fed to the H.265 demuxer the same bytes decode to nothing at all, silently.
  const high = readFileSync(join(new URL('.', import.meta.url).pathname, 'fixtures/high-cabac-keyframe.h264'));

  const still = await decodeStill(binary!, high, 1280, 'h264');
  assert.ok(still, 'a High/CABAC keyframe decoded to nothing');
  assert.equal(still.width, 640);
  assert.equal(still.height, 360);

  assert.equal(await decodeStill(binary!, high, 1280, 'h265'), undefined, 'the wrong demuxer answers nothing');
});
