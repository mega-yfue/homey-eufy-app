import { test } from 'vitest';
import assert from 'node:assert/strict';
import { encodingOf, unescape } from '../lib/video-profile.js';

/** Wrap NAL bodies as an Annex-B access unit, the shape a live frame arrives in. */
const au = (...nals: number[][]) =>
  Buffer.concat(nals.map((n) => Buffer.concat([Buffer.from([0, 0, 0, 1]), Buffer.from(n)])));

const hex = (s: string) => s.split(/\s+/).filter(Boolean).map((b) => parseInt(b, 16));

/**
 * A textbook H.264 High profile SPS, with the emulation-prevention bytes a real one carries.
 * `67` SPS · `64` profile_idc 100 (High) · `00` constraints · `28` level_idc 40 → L4.0.
 */
const SPS_HIGH = hex('67 64 00 28 AC D9 40 78 02 27 E5 C0 44 00 00 03 00 04 00 00 03 00 CA 3C 60 C6 58');
/** `67` SPS · `42` profile_idc 66 · `C0` constraint_set0+1 → Constrained Baseline · `1E` L3.0. */
const SPS_CONSTRAINED_BASELINE = hex('67 42 C0 1E D9 00 78 02 27 E5 84 00 00 03 00 04 00 00 03 00 CA 3C 58 B6 58');
/** PPS with `entropy_coding_mode_flag` set: ue(0), ue(0), 1 → the top three bits of `EE` are 1,1,1. */
const PPS_CABAC = hex('68 EE 3C 80');
/** The same two ue(0)s, then a 0 → CAVLC. */
const PPS_CAVLC = hex('68 CE 3C 80');
/** H.265: NAL type (0x42 >> 1) & 0x3f = 33 (SPS); byte 3 low five bits = general_profile_idc 1 = Main. */
const SPS_H265_MAIN = hex('42 01 01 01 60 00 00 03 00 90 00 00 03 00 00 03 00 3C A0 05 02 01 61 65 95 9A 49 32 BC 05');

test('a High-profile CABAC stream is read as exactly that', () => {
  // This is the case that rules out the small decoders, so it is the one worth being sure of.
  const e = encodingOf(au(SPS_HIGH, PPS_CABAC, [0x65, 0x88]))!;
  assert.equal(e.codec, 'h264');
  assert.equal(e.profile, 'High');
  assert.equal(e.level, '4.0');
  assert.equal(e.entropy, 'CABAC');
});

test('Baseline with constraint_set1 is named Constrained Baseline', () => {
  // The distinction matters: Broadway.js targets Constrained Baseline specifically, not "profile 66".
  const e = encodingOf(au(SPS_CONSTRAINED_BASELINE, PPS_CAVLC, [0x65, 0x88]))!;
  assert.equal(e.profile, 'Constrained Baseline');
  assert.equal(e.level, '3.0');
  assert.equal(e.entropy, 'CAVLC');
});

test('the entropy mode is read off the PPS, not guessed from the profile', () => {
  // High profile permits either, so the PPS is the only honest source.
  assert.equal(encodingOf(au(SPS_HIGH, PPS_CAVLC))!.entropy, 'CAVLC');
  assert.equal(encodingOf(au(SPS_HIGH, PPS_CABAC))!.entropy, 'CABAC');
});

test('H.265 is recognised and named, and never mistaken for H.264', () => {
  // The NAL type bits differ between the two codecs, and 0x42 read as H.264 would be a non-IDR slice.
  const e = encodingOf(au(SPS_H265_MAIN, [0x26, 0x01, 0xaf]))!;
  assert.equal(e.codec, 'h265');
  assert.equal(e.profile, 'Main');
});

test('three-byte start codes are read as well as four', () => {
  const short = Buffer.concat([Buffer.from([0, 0, 1]), Buffer.from(SPS_HIGH), Buffer.from([0, 0, 1]), Buffer.from(PPS_CABAC)]);
  assert.equal(encodingOf(short)?.profile, 'High');
});

test('a frame with no parameter sets answers nothing, rather than guessing', () => {
  // Cameras announce SPS/PPS once, with the first keyframe — every later frame lands here.
  assert.equal(encodingOf(au([0x41, 0x9a, 0x00])), undefined);
  assert.equal(encodingOf(Buffer.alloc(0)), undefined);
});

test('an unknown profile is reported by number instead of being dropped', () => {
  // A profile this table does not name is still a fact worth printing — Scalable Baseline (83) here.
  assert.equal(encodingOf(au([0x67, 0x53, 0x00, 0x28], PPS_CABAC))!.profile, 'profile_idc 83');
});

test('emulation-prevention bytes are stripped, and only those', () => {
  // `00 00 03` is an encoder artefact standing in for `00 00`, not data. The exp-Golomb fields are
  // read over the unescaped bitstream, because reading the raw bytes gives a plausible WRONG answer
  // rather than an error — the worst kind of bug to have behind a codec decision.
  assert.deepEqual([...unescape(Buffer.from([0x00, 0x00, 0x03, 0x01]))], [0x00, 0x00, 0x01]);
  assert.deepEqual([...unescape(Buffer.from([0x00, 0x00, 0x03, 0x00, 0x00, 0x03]))], [0, 0, 0, 0]);
  // `00 00 03 03` unescapes to `00 00 03`: the SECOND 03 is data, since it follows an 03, not two zeroes.
  assert.deepEqual([...unescape(Buffer.from([0x00, 0x00, 0x03, 0x03]))], [0x00, 0x00, 0x03]);
  // A `03` that is not preceded by two zeroes is ordinary data and must survive.
  assert.deepEqual([...unescape(Buffer.from([0x00, 0x03, 0x03]))], [0x00, 0x03, 0x03]);
  assert.deepEqual([...unescape(Buffer.from([0x67, 0x64, 0x03]))], [0x67, 0x64, 0x03]);
});

test('a real SPS carrying emulation bytes still reads correctly', () => {
  // SPS_HIGH contains two `00 00 03` runs, which is why it is used verbatim rather than trimmed.
  assert.ok(SPS_HIGH.join(' ').includes('0 0 3'), 'the fixture should exercise the escape path');
  assert.equal(encodingOf(au(SPS_HIGH, PPS_CABAC))!.profile, 'High');
});
