import { test } from 'vitest';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SnapshotDecoder, captureStill, refusalFor, type LiveFrame } from '../lib/snapshot.js';
import { encodingIn } from '../lib/video-profile.js';
import { useFfmpeg } from '../lib/ffmpeg.js';

/**
 * What a capture does around the decode — the stream, the refusal, the giving up.
 *
 * The decode itself is `ffmpeg`'s and lives in `test/ffmpeg.test.ts`, which needs a real binary. These
 * specs are about the parts that are this app's: that a live consumer is always released, that a
 * stream nothing here can decode ends the attempt at once rather than holding a camera open, and that
 * a keyframe with no parameter sets is skipped rather than treated as a failure.
 *
 * `useFfmpeg` pins whether this host has one, so each spec states which case it is exercising instead
 * of inheriting whatever the machine happens to have. Without that, a developer with a cached binary
 * and CI without one would run different tests from the same file.
 */

/** One Annex-B access unit: SPS + PPS + IDR, H.264 Constrained Baseline L2.1, 560×304. */
const KEYFRAME = readFileSync('test/fixtures/baseline-keyframe.h264');

/** A synthetic High-profile SPS — a stream the app once refused and now decodes. */
const HIGH_PROFILE = Buffer.concat([
  Buffer.from([0, 0, 0, 1]),
  Buffer.from([0x67, 0x64, 0x00, 0x28]),
  Buffer.from([0, 0, 0, 1]),
  Buffer.from([0x68, 0xee, 0x3c, 0x80]),
]);

test('the fixture is read for what it is', () => {
  const e = encodingIn(KEYFRAME);
  assert.equal(e?.codec, 'h264');
  assert.equal(e?.entropy, 'CAVLC');
  assert.match(e?.profile ?? '', /Baseline/);
});

test('frames before the first keyframe are skipped, not treated as an error', async () => {
  // A stream joined mid-GOP delivers delta frames first; the caller keeps feeding until a keyframe.
  const decoder = new SnapshotDecoder('/nonexistent/ffmpeg');
  const delta = Buffer.concat([Buffer.from([0, 0, 0, 1]), Buffer.from([0x41, 0x9a, 0x00])]);
  assert.equal(await decoder.feed(delta), undefined);
  assert.equal(decoder.encoding, undefined, 'nothing was claimed about a stream not yet seen');
});

test('a host with no ffmpeg refuses on the first keyframe, whatever the profile', async () => {
  // One decoder now, and it is a child process. A host that cannot run one has no snapshot at all —
  // Homey Cloud spawns nothing — and saying so on the first keyframe is what stops the caller
  // reopening the camera for every attempt.
  for (const frame of [KEYFRAME, HIGH_PROFILE]) {
    await assert.rejects(() => new SnapshotDecoder().feed(frame), /no ffmpeg/);
  }
});

test('the profiles the old in-process decoders refused are no longer refused', async () => {
  // Broadway was Constrained Baseline only, and this fleet has cameras sending High with CABAC. A path
  // is enough to change the decision; reaching the binary is test/ffmpeg.test.ts's job.
  const decoder = new SnapshotDecoder('/nonexistent/ffmpeg');
  assert.equal(await decoder.feed(HIGH_PROFILE), undefined, 'no picture, but no refusal either');
  assert.equal(decoder.encoding?.profile, 'High');
  assert.equal(decoder.encoding?.entropy, 'CABAC');
});

test('AV1 is refused even where there is an ffmpeg, because nothing here demuxes it', () => {
  assert.match(refusalFor({ codec: 'av1', profile: 'Main' }), /OBU/);
  assert.match(refusalFor(undefined), /no parameter sets/);
});

test('a frame without parameter sets never reaches the decoder, even once the stream is identified', async () => {
  // A stand-in decoder that only records being started, and never produces a picture.
  const dir = mkdtempSync(join(tmpdir(), 'snapshot-'));
  const fake = join(dir, 'ffmpeg');
  writeFileSync(fake, '#!/bin/sh\necho run >> "$0.runs"\ncat > /dev/null\nexit 1\n', { mode: 0o755 });
  const runs = () => (existsSync(`${fake}.runs`) ? readFileSync(`${fake}.runs`, 'utf8').trim().split('\n').length : 0);
  try {
    const decoder = new SnapshotDecoder(fake);
    await decoder.feed(KEYFRAME).catch(() => undefined);
    assert.equal(runs(), 1, 'the keyframe should have been put to the decoder');
    await decoder.feed(Buffer.from([0, 0, 0, 1, 0x41, 0x9a])).catch(() => undefined);
    assert.equal(runs(), 1, 'a delta frame started a decoder that could not have decoded it');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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

test('a stream is stopped on every exit, including the ones that fail', async () => {
  // A snapshot opens a live consumer on the camera. Every exit — refusal, timeout, a stream error —
  // has to close it, or a camera that cannot produce a keyframe leaks one consumer per attempt, which
  // is the shape of every memory bug this app has had.
  useFfmpeg(undefined);
  try {
    for (const frames of [
      [{ keyframe: true, data: KEYFRAME }], // refused: this host has no decoder
      [{ keyframe: false, data: Buffer.from([0, 0, 0, 1, 0x41]) }], // never decodable → timeout
    ]) {
      let stopped = 0;
      await captureStill(async () => stream(frames, () => (stopped += 1)), 40).catch(() => undefined);
      assert.equal(stopped, 1, 'the live consumer must be released exactly once');
    }
  } finally {
    useFfmpeg();
  }
});

test('an unsupported stream ends the capture at once rather than waiting out the timeout', async () => {
  useFfmpeg(undefined);
  try {
    let stopped = false;
    const started = Date.now();
    await assert.rejects(
      captureStill(async () => stream([{ keyframe: true, data: KEYFRAME }], () => (stopped = true)), 5_000),
      /no ffmpeg/,
    );
    assert.ok(stopped, 'the camera must not be left open');
    assert.ok(Date.now() - started < 2_000, 'a refusal is known on the first keyframe, not on the timeout');
  } finally {
    useFfmpeg();
  }
});
