import { test } from 'vitest';
import assert from 'node:assert/strict';
import {
  Fmp4Session,
  buildInit,
  collectParameterSets,
  describeAccessUnit,
  detectCodec,
  isKeyframe,
  parseAnnexB,
  toLengthPrefixed,
} from '../lib/fmp4.js';

/**
 * The container, checked without a player.
 *
 * A muxer fails in the one way that is hardest to see: the bytes look like an MP4, the boxes nest, and
 * a decoder makes noise or nothing out of it. So these assert the things a player actually reads —
 * that every box tiles its parent exactly, that the `trun`'s `data_offset` lands on the first sample
 * byte rather than near it, and that the codec configuration carries what the SPS said rather than
 * what was assumed.
 */

/** Walk the box tree, asserting every container is exactly filled by its children. */
function walk(buf: Buffer, at = 0, end = buf.length, depth = 0): string[] {
  const seen: string[] = [];
  const containers = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'dinf', 'mvex', 'moof', 'traf']);
  while (at < end) {
    assert.ok(at + 8 <= end, `box header runs past its parent at ${at}`);
    const size = buf.readUInt32BE(at);
    const type = buf.subarray(at + 4, at + 8).toString('latin1');
    assert.ok(size >= 8, `box ${type} claims size ${size}`);
    assert.ok(at + size <= end, `box ${type} (${size}) overruns its parent by ${at + size - end}`);
    seen.push(type);
    if (containers.has(type)) seen.push(...walk(buf, at + 8, at + size, depth + 1));
    // `stsd` is a full box whose payload is a version, flags and an entry count before its children.
    if (type === 'stsd') seen.push(...walk(buf, at + 16, at + size, depth + 1));
    // A visual sample entry carries 78 bytes of geometry before the codec configuration box.
    if (type === 'avc1' || type === 'hvc1') seen.push(...walk(buf, at + 8 + 78, at + size, depth + 1));
    at += size;
  }
  assert.equal(at, end, 'children do not tile their parent exactly');
  return seen;
}

const AVC_SPS = Buffer.from([0x67, 0x42, 0xc0, 0x1e, 0xd9, 0x00, 0x80]);
const AVC_PPS = Buffer.from([0x68, 0xce, 0x3c, 0x80]);
const HEVC_VPS = Buffer.from([0x40, 0x01, 0x0c, 0x01]);
const HEVC_PPS = Buffer.from([0x44, 0x01, 0xc1]);

/**
 * A synthetic H.265 SPS carrying `ptl`, and the fields `hvcC` reads after it.
 *
 * Written bit by bit rather than as a byte blob because everything after `profile_tier_level` is
 * Exp-Golomb coded and does not land on byte boundaries — which is the whole reason parsing it is
 * worth testing.
 */
function hevcSps(ptl: Buffer, opts: { chromaFormat?: number; bitDepth?: number; subLayers?: number } = {}): Buffer {
  const chromaFormat = opts.chromaFormat ?? 1;
  const bitDepth = opts.bitDepth ?? 8;
  const subLayers = opts.subLayers ?? 0;
  const bits: number[] = [];
  const put = (value: number, count: number) => {
    for (let i = count - 1; i >= 0; i--) bits.push((value >> i) & 1);
  };
  const ue = (value: number) => {
    const v = value + 1;
    const width = 32 - Math.clz32(v);
    put(0, width - 1);
    put(v, width);
  };

  put(0, 4); // sps_video_parameter_set_id
  put(subLayers, 3);
  put(1, 1); // sps_temporal_id_nesting_flag
  for (const byte of ptl) put(byte, 8);
  for (let i = 0; i < subLayers; i++) put(0, 2); // no sub-layer profile/level present
  if (subLayers > 0) put(0, 2 * (8 - subLayers)); // reserved_zero_2bits
  ue(0); // sps_seq_parameter_set_id
  ue(chromaFormat);
  if (chromaFormat === 3) put(0, 1);
  ue(1920);
  ue(1080);
  put(0, 1); // conformance_window_flag
  ue(bitDepth - 8);
  ue(bitDepth - 8);

  const bytes = [0x42, 0x01]; // HEVC NAL header: type 33 (SPS), layer 0, tid 1
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let b = 0; b < 8; b++) byte = (byte << 1) | (bits[i + b] ?? 0);
    bytes.push(byte);
  }
  return Buffer.from(bytes);
}

test('parseAnnexB splits on 3- and 4-byte start codes', () => {
  const buf = Buffer.from([0, 0, 0, 1, 0x67, 0xaa, 0, 0, 1, 0x68, 0xbb, 0xcc, 0, 0, 0, 1, 0x65, 0xdd]);
  const nals = parseAnnexB(buf);
  assert.deepEqual(nals.map((n) => [...n]), [[0x67, 0xaa], [0x68, 0xbb, 0xcc], [0x65, 0xdd]]);
});

test('an access unit is described by its start code and NAL headers', () => {
  const vps = Buffer.from([0, 0, 0, 1, 0x40, 0x01, 0x0c]);
  const idr = Buffer.from([0, 0, 1, 0x26, 0x01, 0xaf]);
  assert.equal(
    describeAccessUnit(Buffer.concat([vps, idr])),
    '13 B, 4-byte start code at offset 0, 2 NAL(s) with headers 4001 2601',
  );
  // A head that is not Annex-B at all, and one with bytes ahead of its first start code: the two
  // shapes a raw demuxer's probe refuses.
  assert.equal(
    describeAccessUnit(Buffer.from([0, 0, 0, 9, 0x26, 0x01])),
    '6 B, no start code (begins 000000092601), 0 NAL(s)',
  );
  assert.match(describeAccessUnit(Buffer.concat([Buffer.from([0xff, 0xff]), idr])), /3-byte start code at offset 2/);
});

test('the codec is told from the parameter-set NAL, not guessed', () => {
  assert.equal(detectCodec([AVC_SPS]), 'avc');
  assert.equal(detectCodec([HEVC_VPS]), 'hevc');
  // An H.264 P-slice decodes as "HEVC type 32" if only the top bits are read — the trap the two-byte
  // header check exists for.
  assert.equal(detectCodec([Buffer.from([0x41, 0x9a, 0x00])]), undefined);
});

test('a keyframe is recognised from its NAL types, not from a flag', () => {
  // The stream flags keyframes; a viewer primed on a delta frame decodes garbage, so the container
  // reads the bytes instead of trusting the flag.
  assert.ok(isKeyframe([Buffer.from([0x65])], 'avc'), 'H.264 IDR');
  assert.ok(isKeyframe([HEVC_VPS], 'hevc'), 'H.265 parameter set');
  assert.ok(isKeyframe([Buffer.from([0x26, 0x01])], 'hevc'), 'H.265 IRAP');
  assert.equal(isKeyframe([Buffer.from([0x41, 0x9a])], 'avc'), false, 'a P-slice is not a keyframe');
});

test('parameter sets are dropped from samples, because avc1/hvc1 forbids them in-band', () => {
  // The branch this was ported from kept them, which is `avc3`/`hev1` territory: tolerated by Chrome,
  // invalid, and the kind of thing a stricter player rejects outright.
  const sample = toLengthPrefixed([AVC_SPS, AVC_PPS, Buffer.from([0x65, 0x11, 0x22])], 'avc');
  assert.equal(sample.readUInt32BE(0), 3, 'only the IDR should be written');
  assert.deepEqual([...sample.subarray(4)], [0x65, 0x11, 0x22]);
  assert.equal(sample.length, 7, 'nothing else came along');
});

test('an H.264 init segment is a well-formed ftyp + moov', () => {
  const init = buildInit({ codec: 'avc', width: 1920, height: 1080, sps: AVC_SPS, pps: AVC_PPS });
  const boxes = walk(init);
  for (const required of ['ftyp', 'moov', 'trak', 'stsd', 'avc1', 'avcC', 'mvex', 'trex']) {
    assert.ok(boxes.includes(required), `no ${required} box`);
  }
  assert.ok(!boxes.includes('hvcC'), 'an H.264 stream must not carry an hvcC');
});

test('hvcC copies profile_tier_level verbatim, un-escaped', () => {
  // Constraint flags are mostly zero, so a real encoder inserts 00 00 03 inside the PTL. Slicing the
  // escaped bytes would shift every field after it.
  const ptl = Buffer.from([0x01, 0x60, 0x00, 0x00, 0x00, 0xb0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x5a]);
  const escaped = Buffer.from([0x01, 0x60, 0x00, 0x00, 0x03, 0x00, 0xb0, 0x00, 0x00, 0x03, 0x00, 0x00, 0x00, 0x5a]);
  const init = buildInit({ codec: 'hevc', width: 1920, height: 1080, vps: HEVC_VPS, sps: hevcSps(escaped), pps: HEVC_PPS });
  walk(init);
  const at = init.indexOf(Buffer.from('hvcC', 'latin1'));
  assert.ok(at > 0, 'no hvcC');
  assert.equal(init[at + 4], 1, 'configurationVersion');
  assert.ok(init.subarray(at + 5, at + 17).equals(ptl), 'emulation-prevention bytes were not removed');
  assert.equal(init[at + 26], 3, 'numOfArrays should be VPS + SPS + PPS');
});

test('hvcC reports the chroma format and bit depth the SPS declares, not 4:2:0 8-bit', () => {
  // The version this was ported from hardcoded 4:2:0 and 8-bit and said so. A decoder configures
  // itself from this box, so an assumption here is a plausible-looking wrong picture rather than an
  // error — which is exactly the failure the H.265 path had never been run far enough to show.
  const ptl = Buffer.alloc(12, 0x11);
  const at = (init: Buffer) => init.indexOf(Buffer.from('hvcC', 'latin1'));

  const yuv420 = buildInit({ codec: 'hevc', width: 1920, height: 1080, vps: HEVC_VPS, pps: HEVC_PPS, sps: hevcSps(ptl) });
  assert.equal(yuv420[at(yuv420) + 20]! & 0x03, 1, '4:2:0');
  assert.equal(yuv420[at(yuv420) + 21]! & 0x07, 0, '8-bit luma');

  const yuv422_10 = buildInit({
    codec: 'hevc', width: 1920, height: 1080, vps: HEVC_VPS, pps: HEVC_PPS,
    sps: hevcSps(ptl, { chromaFormat: 2, bitDepth: 10 }),
  });
  assert.equal(yuv422_10[at(yuv422_10) + 20]! & 0x03, 2, '4:2:2');
  assert.equal(yuv422_10[at(yuv422_10) + 21]! & 0x07, 2, '10-bit luma');
  assert.equal(yuv422_10[at(yuv422_10) + 22]! & 0x07, 2, '10-bit chroma');
});

test('a multi-temporal-layer SPS is parsed rather than refused', () => {
  // The ported version threw here rather than write a wrong box. Skipping the sub-layer flags is a
  // dozen lines, and refusing a stream the container can carry is worse than reading it.
  const ptl = Buffer.alloc(12, 0x11);
  const init = buildInit({
    codec: 'hevc', width: 1920, height: 1080, vps: HEVC_VPS, pps: HEVC_PPS,
    sps: hevcSps(ptl, { subLayers: 2, chromaFormat: 1, bitDepth: 8 }),
  });
  const at = init.indexOf(Buffer.from('hvcC', 'latin1'));
  assert.equal(init[at + 20]! & 0x03, 1, 'the fields after the sub-layer flags are still found');
});

test('init refuses to build without the parameter sets it needs', () => {
  assert.throws(() => buildInit({ codec: 'avc', width: 1, height: 1, sps: AVC_SPS }), /SPS\/PPS/);
  assert.throws(() => buildInit({ codec: 'hevc', width: 1, height: 1, sps: AVC_SPS, pps: AVC_PPS }), /VPS/);
});

test("a fragment's data_offset lands exactly on the first sample byte", () => {
  // The offset is a constant derived from the box sizes. If any box grows, the player reads sample
  // data from the wrong byte and decodes noise — silently.
  const sample = toLengthPrefixed([Buffer.from([0x65, 1, 2, 3, 4, 5])], 'avc');
  const fragment = new Fmp4Session().fragment(sample, 40, true);
  walk(fragment);

  const trun = fragment.indexOf(Buffer.from('trun', 'latin1'));
  const dataOffset = fragment.readUInt32BE(trun + 12);
  const mdat = fragment.indexOf(Buffer.from('mdat', 'latin1'));
  assert.equal(dataOffset, mdat + 4, 'data_offset must point past the mdat header');
  assert.ok(fragment.subarray(dataOffset).equals(sample), 'and the bytes there must be the sample');
});

test('each viewer gets its own timeline, so a late joiner starts at zero', () => {
  const early = new Fmp4Session();
  const sample = toLengthPrefixed([Buffer.from([0x65, 0x00])], 'avc');
  for (let i = 0; i < 5; i++) early.fragment(sample, 40, i === 0);

  const late = new Fmp4Session();
  const first = late.fragment(sample, 40, true);
  const tfdt = first.indexOf(Buffer.from('tfdt', 'latin1'));
  assert.equal(first.readBigUInt64BE(tfdt + 8), 0n, 'a viewer joining late must not be told to seek');
  assert.equal(first.readUInt32BE(first.indexOf(Buffer.from('mfhd', 'latin1')) + 8), 1, 'and its sequence starts at 1');
});

test('the sync flag distinguishes keyframes from delta frames', () => {
  const session = new Fmp4Session();
  const sample = toLengthPrefixed([Buffer.from([0x65, 0x00])], 'avc');
  const flagsAt = (fragment: Buffer) => fragment.readUInt32BE(fragment.indexOf(Buffer.from('trun', 'latin1')) + 24);
  assert.equal(flagsAt(session.fragment(sample, 40, true)), 0x02000000);
  assert.equal(flagsAt(session.fragment(sample, 40, false)), 0x01010000);
});

test('the parameter sets a keyframe carries are the ones the init segment is built from', () => {
  const sets = collectParameterSets([HEVC_VPS, hevcSps(Buffer.alloc(12, 0x11)), HEVC_PPS], 'hevc');
  assert.ok(sets.vps && sets.sps && sets.pps, 'all three must be found');
  assert.equal(collectParameterSets([AVC_SPS], 'avc').pps, undefined, 'a missing one stays missing');
});
