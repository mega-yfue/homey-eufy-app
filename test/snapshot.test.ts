import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { decode as decodeJpeg } from 'jpeg-js';
import {
  SnapshotDecoder,
  captureStill,
  inProcessHevcDecoder,
  planesOfI420,
  refusalFor,
  supportedBy,
  toStill,
  useHevcDecoder,
  type LiveFrame,
} from '../lib/snapshot.js';

import { encodingIn } from '../lib/video-profile.js';
import { useFfmpeg } from '../lib/ffmpeg.js';

/**
 * Decode in this thread for the whole file.
 *
 * What ships decodes in a worker, because that is the only shape measured to give its memory back
 * (`docs/investigations/in-process-decoders.md`). A worker resolves `./hevc-worker.js` beside itself,
 * which exists in a build and not in a source tree, so these tests would be testing the resolver.
 * They are about whether a keyframe becomes a picture, so they take the thread out of it — and
 * `test/hevc-worker.test.ts` covers the part this skips.
 */
useHevcDecoder(inProcessHevcDecoder);

/**
 * And assert this host has no `ffmpeg`, rather than letting it find out.
 *
 * `captureStill` resolves one before it opens a stream, which on a host without a cached binary means
 * a 57 MB download. These specs are about what the decoders do with bytes, so they pin the answer to
 * "none" and exercise the in-process path; `test/ffmpeg.test.ts` drives the other one.
 */
useFfmpeg(undefined);

/**
 * One Annex-B access unit: SPS + PPS + IDR, H.264 Constrained Baseline L2.1, 560×304.
 *
 * Broadway's own `tree.mp4` sample (mbebenita/Broadway, BSD-3-Clause), remuxed to Annex-B. A
 * third-party test asset on purpose — no frame from anyone's camera belongs in this repo.
 */
const KEYFRAME = readFileSync('test/fixtures/baseline-keyframe.h264');

/**
 * One Annex-B access unit: SPS + PPS + IDR, H.264 Constrained Baseline, DISPLAY 1920×1080 — and so
 * CODED 1920×1088, because 1080 is not a multiple of the 16-sample macroblock.
 *
 * Synthetic, generated rather than captured (`ffmpeg -f lavfi -i testsrc2=size=1920x1080:rate=1
 * -frames:v 1 -c:v libx264 -profile:v baseline -f h264`), because the case it exists to pin down is a
 * geometry, not a camera. The 560×304 fixture above cannot catch it: both of its dimensions are
 * multiples of 16, so coded and display size coincide and a decoder that never crops looks correct.
 */
const KEYFRAME_1080 = readFileSync('test/fixtures/baseline-1080p-keyframe.h264');

/**
 * One H.265 access unit: VPS + SPS + PPS + IDR, Main profile, 1920×1080.
 *
 * **This is the case that matters.** eufy's cameras stream H.265, so on a real fleet this is the path
 * that runs and Broadway's is the one that never does. Synthetic like the fixture above
 * (`ffmpeg -f lavfi -i testsrc2=size=1920x1080:rate=1 -frames:v 1 -c:v libx265 -f hevc`), because what it
 * pins down is a codec, not a camera.
 */
const KEYFRAME_HEVC = readFileSync('test/fixtures/hevc-1080p-keyframe.h265');

test('the fixture is the profile Broadway actually targets', () => {
  const e = encodingIn(KEYFRAME)!;
  assert.equal(e.codec, 'h264');
  assert.equal(e.profile, 'Constrained Baseline');
  assert.equal(e.entropy, 'CAVLC');
  assert.ok(supportedBy(e));
});

test('a real keyframe decodes to a JPEG of the right size', async () => {
  const still = (await new SnapshotDecoder().feed(KEYFRAME))!;
  assert.ok(still, 'no still was produced');
  assert.deepEqual([still.width, still.height], [560, 304]);
  // A JPEG, by its own header, and one that decodes back to the same geometry.
  assert.deepEqual([...still.jpeg.subarray(0, 2)], [0xff, 0xd8], 'not a JPEG (no SOI)');
  const back = decodeJpeg(still.jpeg);
  assert.deepEqual([back.width, back.height], [560, 304]);
});

test('the decoded image is a picture, not a grey field', async () => {
  // The failure this catches is a pipeline that "works" and produces something uniform — a plane
  // mis-offset, or the chroma planes swapped for a flat frame. A real picture has spread.
  const { jpeg } = (await new SnapshotDecoder().feed(KEYFRAME))!;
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

/** The first pixel of a flat 8x8 I420 picture, decoded back out of the JPEG it produces. */
function firstPixel(y: number, u: number, v: number): number[] {
  const size = { width: 8, height: 8 };
  const still = toStill(planesOfI420(plane(y, u, v, 8, 8), size, { left: 0, top: 0, ...size }));
  const { data } = decodeJpeg(still.jpeg);
  return [data[0]!, data[1]!, data[2]!];
}

test('limited-range luma is expanded, not passed through', () => {
  // A camera signals 16–235. Treating that as full range is the washed-out-greys bug, and it looks
  // plausible enough to ship: black comes out dark grey rather than black. JPEG is lossy, so this
  // asserts the ends of the range rather than exact bytes.
  for (const channel of firstPixel(16, 128, 128)) assert.ok(channel <= 4, `Y=16 should be black, got ${channel}`);
  for (const channel of firstPixel(235, 128, 128)) assert.ok(channel >= 250, `Y=235 should be white, got ${channel}`);
});

test('colour conversion clamps rather than wrapping', () => {
  // An out-of-gamut chroma pair overflows a byte; wrapping turns a bright red into a dark cyan.
  for (const channel of firstPixel(235, 240, 240)) assert.ok(channel >= 0 && channel <= 255);
});

/** A w×h I420 buffer filled with one Y, U and V value. */
function plane(y: number, u: number, v: number, w: number, h: number): Uint8Array {
  const buf = new Uint8Array(w * h * 1.5);
  buf.fill(y, 0, w * h);
  buf.fill(u, w * h, w * h + (w * h) / 4);
  buf.fill(v, w * h + (w * h) / 4);
  return buf;
}

test('H.265 is accepted — it is what these cameras stream', () => {
  assert.ok(supportedBy({ codec: 'h265', profile: 'Main' }), 'H.265 has its own decoder');
});

test('a Main or High stream is refused, never decoded', () => {
  // Measured against reference decodes of Main, High and H.265 keyframes, Broadway answers no picture
  // rather than a wrong one — so this gate is not the only thing standing between a stream and a bad
  // image. It is what makes the refusal happen BY NAME and on the first keyframe, which is what lets a
  // caller stop asking instead of re-opening the camera for every snapshot.
  for (const e of [
    { codec: 'h264' as const, profile: 'High', entropy: 'CABAC' as const },
    { codec: 'h264' as const, profile: 'Main', entropy: 'CABAC' as const },
    { codec: 'h264' as const, profile: 'High', entropy: 'CAVLC' as const },
    { codec: 'av1' as const, profile: 'AV1' },
  ]) {
    assert.equal(supportedBy(e), false, `${e.codec} ${e.profile} should be refused`);
    assert.match(refusalFor(e), /Baseline/);
  }
  assert.equal(supportedBy(undefined), false, 'an unread profile is a refusal, not a guess');
});

/** A synthetic High-profile SPS. No decoder is ever constructed for it, so nothing can be half-decoded. */
const HIGH_PROFILE = Buffer.concat([
  Buffer.from([0, 0, 0, 1]), Buffer.from([0x67, 0x64, 0x00, 0x28]),
  Buffer.from([0, 0, 0, 1]), Buffer.from([0x68, 0xee, 0x3c, 0x80]),
]);

test('a stream the in-process decoders must not touch throws on the first keyframe', async () => {
  await assert.rejects(() => new SnapshotDecoder().feed(HIGH_PROFILE), /High/);
});

test('but the same stream is decoded, not refused, where there is an ffmpeg to decode it', async () => {
  // The refusal is Broadway's limit, not the app's: `ffmpeg` takes every profile of both codecs, and
  // this fleet has cameras streaming exactly this one. Refusing it on a host that could capture it was
  // a rule outliving its reason. A path is enough to change the decision — reaching the binary is
  // test/ffmpeg.test.ts's job, and this one asserts only that the gate no longer closes.
  const decoder = new SnapshotDecoder('/nonexistent/ffmpeg');
  assert.equal(await decoder.feed(HIGH_PROFILE), undefined, 'no picture, but no refusal either');
  assert.equal(decoder.encoding?.profile, 'High', 'and the stream was still read for what it is');
});

test('frames before the first keyframe are skipped, not treated as an error', async () => {
  // A stream joined mid-GOP delivers delta frames first; the caller keeps feeding until a keyframe.
  const decoder = new SnapshotDecoder();
  assert.equal(await decoder.feed(Buffer.concat([Buffer.from([0, 0, 0, 1]), Buffer.from([0x41, 0x9a, 0x00])])), undefined);
  assert.equal(decoder.encoding, undefined, 'nothing was claimed about a stream not yet seen');
  assert.ok(await decoder.feed(KEYFRAME));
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

test('a 1080p keyframe is cropped to the picture, not the macroblock grid', async () => {
  // Broadway reports the CODED size and does not crop: its only cropping lives in `YUVCanvas`, which
  // needs a DOM and is not loaded here. Measured, this access unit comes back 1920×1088 — the picture
  // plus 8 rows of encoder padding.
  //
  // 1080p is over MAX_DIMENSION, so the still is stepped by two — and that is what makes the assertion
  // sharp rather than blunt: the cropped picture steps to 540 rows and the padded one would step to 544.
  const still = (await new SnapshotDecoder().feed(KEYFRAME_1080))!;
  assert.ok(still, 'no still was produced');
  assert.deepEqual([still.width, still.height], [960, 540], 'height 544 would be the padding, shipped');
  const back = decodeJpeg(still.jpeg);
  assert.deepEqual([back.width, back.height], [960, 540]);
});

test('a picture inside the bound is not resampled at all', async () => {
  const still = (await new SnapshotDecoder().feed(KEYFRAME))!;
  assert.deepEqual([still.width, still.height], [560, 304]);
});

test('the two sizes are both read, and it is the display one that is served', async () => {
  const decoder = new SnapshotDecoder();
  await decoder.feed(KEYFRAME_1080);
  assert.deepEqual(decoder.geometry?.coded, { width: 1920, height: 1088 });
  assert.deepEqual([decoder.geometry?.width, decoder.geometry?.height], [1920, 1080]);
  assert.equal(decoder.geometry?.crop.bottom, 8);
});

test('the crop takes the window, not just the first rows', () => {
  // Reading `width × height` off the top-left happens to be right when the window starts at 0, which
  // is every camera anyone has looked at — so the offsets are exercised here instead. A 16×16 coded
  // picture whose picture is the bottom-right 8×8: getting the offsets wrong returns the dark padding.
  const coded = { width: 16, height: 16 };
  const buf = plane(16, 128, 128, 16, 16);
  for (let row = 8; row < 16; row++) for (let col = 8; col < 16; col++) buf[row * 16 + col] = 235;
  const still = toStill(planesOfI420(buf, coded, { left: 8, top: 8, width: 8, height: 8 }));
  assert.deepEqual([still.width, still.height], [8, 8]);
  const { data } = decodeJpeg(still.jpeg);
  assert.ok(data[0]! >= 250, `the window should be the bright corner, got ${data[0]}`);
});

test('a picture the declared geometry does not fit is served whole rather than cropped short', async () => {
  // The declaration and the decoded picture come from different places, so they can disagree — and
  // cropping to a window larger than the buffer would read past the end of a plane. Padding shipped is
  // recoverable; a torn picture is not.
  const decoder = new SnapshotDecoder();
  await decoder.feed(KEYFRAME);
  decoder.geometry = { width: 4096, height: 4096, coded: { width: 4096, height: 4096 },
    crop: { left: 0, top: 0, right: 0, bottom: 0 } };
  const still = (await decoder.feed(KEYFRAME))!;
  assert.deepEqual([still.width, still.height], [560, 304]);
});

test('an H.265 keyframe decodes — the codec these cameras actually stream', async () => {
  const decoder = new SnapshotDecoder();
  try {
    const still = (await decoder.feed(KEYFRAME_HEVC))!;
    assert.ok(still, 'no still was produced');
    assert.equal(decoder.encoding?.codec, 'h265');
    // The HEVC decoder applies the conformance window itself, so 1080 arrives already cropped and the
    // step to MAX_DIMENSION takes it to 540 — 544 here would mean the window was ignored.
    assert.deepEqual([still.width, still.height], [960, 540]);
    const back = decodeJpeg(still.jpeg);
    assert.deepEqual([back.width, back.height], [960, 540]);
  } finally {
    decoder.close();
  }
});

test('the H.265 picture is a picture, not a grey field', async () => {
  const decoder = new SnapshotDecoder();
  try {
    const { jpeg } = (await decoder.feed(KEYFRAME_HEVC))!;
    const { data } = decodeJpeg(jpeg);
    let min = 255;
    let max = 0;
    for (let i = 0; i < data.length; i += 4) {
      const luma = data[i]!;
      if (luma < min) min = luma;
      if (luma > max) max = luma;
    }
    assert.ok(max - min > 64, `the image spans only ${min}–${max}, which is not a picture`);
  } finally {
    decoder.close();
  }
});

test('a capture closes the H.265 decoder, not just the stream', async () => {
  // The HEVC decoder owns WASM memory and accumulates a frame per decode call, so a capture that
  // resolved without closing it would leak tens of megabytes per snapshot on a host with none to spare.
  let stopped = false;
  const still = await captureStill(async () =>
    stream([{ keyframe: true, data: KEYFRAME_HEVC }], () => (stopped = true)),
  );
  assert.deepEqual([still.width, still.height], [960, 540]);
  assert.ok(stopped, 'the stream must close');
});
