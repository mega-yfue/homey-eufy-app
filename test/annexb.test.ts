import { test } from 'vitest';
import assert from 'node:assert/strict';
import { describeAccessUnit, isKeyframe, parseAnnexB } from '../lib/annexb.js';

const HEVC_VPS = Buffer.from([0x40, 0x01, 0x0c, 0x01]);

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

test('a keyframe is recognised from its NAL types, not from a flag', () => {
  // The stream flags keyframes; a viewer primed on a delta frame decodes garbage, so the container
  // reads the bytes instead of trusting the flag.
  assert.ok(isKeyframe([Buffer.from([0x65])], 'avc'), 'H.264 IDR');
  assert.ok(isKeyframe([HEVC_VPS], 'hevc'), 'H.265 parameter set');
  assert.ok(isKeyframe([Buffer.from([0x26, 0x01])], 'hevc'), 'H.265 IRAP');
  assert.equal(isKeyframe([Buffer.from([0x41, 0x9a])], 'avc'), false, 'a P-slice is not a keyframe');
});
