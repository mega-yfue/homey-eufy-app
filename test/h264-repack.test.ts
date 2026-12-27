import { test } from 'vitest';
import assert from 'node:assert/strict';
import { H264Repack } from '../lib/h264-repack.js';

const SDP = 'v=0\r\nm=video 0 RTP/AVP 96\r\na=rtpmap:96 H264/90000\r\nm=audio 0 RTP/AVP 97\r\na=rtpmap:97 MPEG4-GENERIC/16000/1\r\n';
const sps = Buffer.from([0x27, 0x64, 0, 0x2a, 0xad]);
const pps = Buffer.from([0x28, 0xee, 0x3c, 0xb0]);
const idr = Buffer.concat([Buffer.from([0x25]), Buffer.alloc(5000, 0xab)]);
const startCode = Buffer.from([0, 0, 0, 1]);

function frame(seq: number, payload: Buffer, { marker = false, type = 96, channel = 0 } = {}): Buffer {
  const head = Buffer.from([0x24, channel, 0, 0, 0x80, type | (marker ? 0x80 : 0), 0, 0, 0, 0, 0, 9, 0, 0, 0, 7]);
  head.writeUInt16BE(12 + payload.length, 2);
  head.writeUInt16BE(seq, 6);
  return Buffer.concat([head, payload]);
}

/** A unit fragmented as the station does: FU-A, every fragment carrying the first NAL's type. */
function fragments(unit: Buffer, seq: number, size = 1000): Buffer[] {
  const out: Buffer[] = [];
  for (let at = 1; at < unit.length; at += size) {
    const part = unit.subarray(at, at + size);
    const last = at + part.length === unit.length;
    const flags = (at === 1 ? 0x80 : 0) | (last ? 0x40 : 0) | ((unit[0] ?? 0) & 0x1f);
    out.push(frame(seq++ & 0xffff, Buffer.concat([Buffer.from([((unit[0] ?? 0) & 0x60) | 28, flags]), part]), { marker: last }));
  }
  return out;
}

function repacker(): { repack: H264Repack; count: () => number } {
  let n = 0;
  const repack = new H264Repack(() => n++);
  repack.describe(SDP);
  return { repack, count: () => n };
}

test('a keyframe sent as one SPS unit becomes its SPS, PPS and picture, with the sequence unbroken', () => {
  const { repack, count } = repacker();
  const unit = Buffer.concat([sps, startCode, pps, startCode, idr]);
  const sent = fragments(unit, 65534); // across the 16-bit wrap
  const next = frame((65534 + sent.length) & 0xffff, Buffer.from([0x21, 1, 2]), { marker: true });
  const out = [...sent, next].flatMap((f) => repack.frame(f));

  assert.equal(count(), 1);
  assert.deepEqual(out[0]?.subarray(16), sps);
  assert.deepEqual(out[1]?.subarray(16), pps);
  const picture = out.slice(2, -1);
  assert.ok(picture.every((f) => ((f[17] ?? 0) & 0x1f) === 5));
  assert.deepEqual(Buffer.concat([Buffer.from([0x25]), ...picture.map((f) => f.subarray(18))]), idr);
  assert.deepEqual(out.map((f) => f.readUInt16BE(6)), out.map((_, i) => (65534 + i) & 0xffff));
  assert.deepEqual(out.map((f) => (f[5] ?? 0) >> 7), out.map((_, i) => (i >= out.length - 2 ? 1 : 0)), 'only the last packet ends the frame');
  assert.ok(out.every((f) => f.readUInt16BE(2) === f.length - 4 && f.readUInt32BE(8) === 9));
});

test('a picture in several slices is split into all of them', () => {
  const { repack } = repacker();
  const out = fragments(Buffer.concat([sps, startCode, pps, startCode, idr, startCode, idr]), 1).flatMap((f) => repack.frame(f));
  assert.equal(out.filter((f) => ((f[16] ?? 0) & 0x1f) === 28 && (f[17] ?? 0) & 0x80).length, 2);
});

test('everything else is passed on as it came', () => {
  const { repack, count } = repacker();
  const frames = [
    ...fragments(idr, 1), // a keyframe already packed by the RFC
    frame(9, sps),
    frame(3, Buffer.from([0x7c, 0x87, 1, 2]), { type: 97, channel: 2 }), // audio
    Buffer.from([0x24, 1, 0, 14, 0x80, 200, 0, 1, ...Buffer.alloc(10)]), // RTCP
    ...fragments(Buffer.concat([sps, Buffer.alloc(2000, 1)]), 10), // an SPS with nothing after it
    ...fragments(Buffer.concat([sps, startCode, pps, startCode, idr]), 20).slice(2), // joined halfway
  ];
  assert.deepEqual(frames.flatMap((f) => repack.frame(f)), frames);
  assert.equal(count(), 0);
});

test('a unit that never ends is passed on when another packet arrives', () => {
  const { repack } = repacker();
  const cut = fragments(Buffer.concat([sps, startCode, idr]), 1).slice(0, 2);
  const next = frame(3, Buffer.from([0x21, 1, 2]), { marker: true });
  assert.deepEqual([...cut, next].flatMap((f) => repack.frame(f)), [...cut, next]);
});

test('nothing is repacked before an SDP named the H.264 payload type', () => {
  const sent = fragments(Buffer.concat([sps, startCode, pps, startCode, idr]), 1);
  const repack = new H264Repack();
  assert.deepEqual(sent.flatMap((f) => repack.frame(f)), sent);
});

test('a header extension and padding do not stop a keyframe from being repacked', () => {
  const { repack, count } = repacker();
  const dressed = fragments(Buffer.concat([sps, startCode, pps, startCode, idr]), 1).map((f) => {
    const out = Buffer.concat([f.subarray(0, 16), Buffer.from([0xbe, 0xde, 0, 1, 1, 2, 3, 4]), f.subarray(16), Buffer.from([0, 0, 3])]);
    out[4] = 0xb0;
    out.writeUInt16BE(out.length - 4, 2);
    return out;
  });
  const out = dressed.flatMap((f) => repack.frame(f));
  assert.equal(count(), 1);
  assert.deepEqual(out[0]?.subarray(16), sps);
  assert.ok(out.every((f) => f[4] === 0x80 && f.readUInt16BE(2) === f.length - 4));
  assert.deepEqual(Buffer.concat([Buffer.from([0x25]), ...out.slice(2).map((f) => f.subarray(18))]), idr);
});

test('a fragmented SPS that is passed on says why', () => {
  const why: string[] = [];
  const repack = new H264Repack(undefined, (w) => why.push(w));
  repack.describe(SDP);
  fragments(Buffer.concat([sps, Buffer.alloc(2000, 1)]), 1).forEach((f) => repack.frame(f));
  assert.deepEqual(why, ['no start code in it']);
});
