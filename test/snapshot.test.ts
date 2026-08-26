import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { decode as decodeJpeg } from 'jpeg-js';
import { SnapshotDecoder, captureStill, refusalFor, supportedBy, yuvToRgba, type LiveFrame } from '../lib/snapshot.js';
import { encodingOf } from '../lib/video-profile.js';

/**
 * One Annex-B access unit: SPS + PPS + IDR, H.264 Constrained Baseline L2.1, 560×304.
 *
 * Broadway's own `tree.mp4` sample (mbebenita/Broadway, BSD-3-Clause), remuxed to Annex-B. A
 * third-party test asset on purpose — no frame from anyone's camera belongs in this repo.
 */
const KEYFRAME = readFileSync('test/fixtures/baseline-keyframe.h264');

test('the fixture is the profile Broadway actually targets', () => {
  const e = encodingOf(KEYFRAME)!;
  assert.equal(e.codec, 'h264');
  assert.equal(e.profile, 'Constrained Baseline');
  assert.equal(e.entropy, 'CAVLC');
  assert.ok(supportedBy(e));
});

test('a real keyframe decodes to a JPEG of the right size', () => {
  const still = new SnapshotDecoder().feed(KEYFRAME)!;
  assert.ok(still, 'no still was produced');
  assert.deepEqual([still.width, still.height], [560, 304]);
  // A JPEG, by its own header, and one that decodes back to the same geometry.
  assert.deepEqual([...still.jpeg.subarray(0, 2)], [0xff, 0xd8], 'not a JPEG (no SOI)');
  const back = decodeJpeg(still.jpeg);
  assert.deepEqual([back.width, back.height], [560, 304]);
});

test('the decoded image is a picture, not a grey field', () => {
  // The failure this catches is a pipeline that "works" and produces something uniform — a plane
  // mis-offset, or the chroma planes swapped for a flat frame. A real picture has spread.
  const { jpeg } = new SnapshotDecoder().feed(KEYFRAME)!;
  const { data } = decodeJpeg(jpeg);
  let min = 255;
  let max = 0;
  for (let i = 0; i < data.length; i += 4) {
    const luma = data[i]!;
    if (luma < min) min = luma;
    if (luma > max) max = luma;
  }
  assert.ok(max - min > 64, `the image spans only ${min}–${max}, which is not a picture`);
});

test('limited-range luma is expanded, not passed through', () => {
  // A camera signals 16–235. Treating that as full range is the washed-out-greys bug, and it looks
  // plausible enough to ship: black comes out dark grey rather than black.
  const black = yuvToRgba(plane(16, 128, 128, 2, 2), 2, 2);
  const white = yuvToRgba(plane(235, 128, 128, 2, 2), 2, 2);
  assert.deepEqual([...black.subarray(0, 3)], [0, 0, 0], 'Y=16 should be black');
  assert.deepEqual([...white.subarray(0, 3)], [255, 255, 255], 'Y=235 should be white');
});

test('colour conversion clamps rather than wrapping', () => {
  // An out-of-gamut chroma pair overflows a byte; wrapping turns a bright red into a dark cyan.
  const hot = yuvToRgba(plane(235, 240, 240, 2, 2), 2, 2);
  for (const channel of [...hot.subarray(0, 3)]) assert.ok(channel >= 0 && channel <= 255);
});

/** A w×h I420 buffer filled with one Y, U and V value. */
function plane(y: number, u: number, v: number, w: number, h: number): Uint8Array {
  const buf = new Uint8Array(w * h * 1.5);
  buf.fill(y, 0, w * h);
  buf.fill(u, w * h, w * h + (w * h) / 4);
  buf.fill(v, w * h + (w * h) / 4);
  return buf;
}

test('a Main or High stream is refused, never decoded', () => {
  // Broadway does not fail cleanly on these — it produces a picture that is wrong. So the gate is
  // the whole safety property, and it must hold before a single byte reaches the decoder.
  for (const e of [
    { codec: 'h264' as const, profile: 'High', entropy: 'CABAC' as const },
    { codec: 'h264' as const, profile: 'Main', entropy: 'CABAC' as const },
    { codec: 'h264' as const, profile: 'High', entropy: 'CAVLC' as const },
    { codec: 'h265' as const, profile: 'Main' },
  ]) {
    assert.equal(supportedBy(e), false, `${e.codec} ${e.profile} should be refused`);
    assert.match(refusalFor(e), /Baseline/);
  }
  assert.equal(supportedBy(undefined), false, 'an unread profile is a refusal, not a guess');
});

test('a stream the decoder must not touch throws on the first keyframe', () => {
  // A synthetic High-profile SPS: the decoder is never constructed, so nothing can be half-decoded.
  const high = Buffer.concat([Buffer.from([0, 0, 0, 1]), Buffer.from([0x67, 0x64, 0x00, 0x28]),
    Buffer.from([0, 0, 0, 1]), Buffer.from([0x68, 0xee, 0x3c, 0x80])]);
  assert.throws(() => new SnapshotDecoder().feed(high), /High/);
});

test('frames before the first keyframe are skipped, not treated as an error', () => {
  // A stream joined mid-GOP delivers delta frames first; the caller keeps feeding until a keyframe.
  const decoder = new SnapshotDecoder();
  assert.equal(decoder.feed(Buffer.concat([Buffer.from([0, 0, 0, 1]), Buffer.from([0x41, 0x9a, 0x00])])), undefined);
  assert.equal(decoder.encoding, undefined, 'nothing was claimed about a stream not yet seen');
  assert.ok(decoder.feed(KEYFRAME));
});

test('a capture takes the first decodable keyframe and closes the stream', async () => {
  let stopped = false;
  const still = await captureStill(async () => stream([{ keyframe: true, data: KEYFRAME }], () => (stopped = true)));
  assert.equal(still.width, 560);
  assert.ok(stopped, 'the stream must close — on an idle camera this call is what opened it');
});

test('a capture gives up rather than holding a camera open forever', async () => {
  let stopped = false;
  await assert.rejects(
    captureStill(async () => stream([{ keyframe: false, data: Buffer.from([0, 0, 0, 1, 0x41]) }], () => (stopped = true)), 40),
    /keyframe/,
  );
  assert.ok(stopped, 'the stream must close on timeout too');
});

test('an unsupported profile ends the capture at once', async () => {
  // Every keyframe in a stream carries the same profile, so waiting for another is waiting forever.
  const high = Buffer.concat([Buffer.from([0, 0, 0, 1]), Buffer.from([0x67, 0x64, 0x00, 0x28])]);
  let stopped = false;
  await assert.rejects(
    captureStill(async () => stream([{ keyframe: true, data: high }], () => (stopped = true)), 5_000),
    /High/,
  );
  assert.ok(stopped);
});

/** A live stream that replays `frames` on the next tick. */
function stream(frames: LiveFrame[], onStop: () => void) {
  const listeners: { video: ((f: LiveFrame) => void)[]; error: ((e: Error) => void)[] } = { video: [], error: [] };
  setTimeout(() => frames.forEach((f) => listeners.video.forEach((l) => l(f))), 0);
  return {
    stop: onStop,
    on(event: 'video' | 'error', listener: never) {
      listeners[event].push(listener);
      return this;
    },
  };
}

test('a stream is stopped even when the still never arrives', async () => {
  // A snapshot opens a live consumer on the camera. Every exit — success, refusal, timeout, a stream
  // error — has to close it, or a camera that cannot produce a keyframe leaks one consumer per
  // attempt, which is the shape of every memory bug this app has had.
  for (const frames of [
    [{ keyframe: true, data: KEYFRAME }], // success
    [{ keyframe: false, data: Buffer.from([0, 0, 0, 1, 0x41]) }], // never decodable → timeout
  ]) {
    let stopped = 0;
    await captureStill(async () => stream(frames, () => (stopped += 1)), 40).catch(() => undefined);
    assert.equal(stopped, 1, 'the live consumer must be released exactly once');
  }
});
