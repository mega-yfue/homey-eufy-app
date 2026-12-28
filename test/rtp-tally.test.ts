import { test } from 'vitest';
import assert from 'node:assert/strict';
import { MediaTally, sdpSections } from '../lib/rtp-tally.js';

/** An interleaved frame: `$`, channel, length, a 12-byte RTP header with `payloadType`, then `payload`. */
function frame(channel: number, payloadType: number, payload: number[]): Buffer {
  const rtp = Buffer.concat([Buffer.from([0x80, payloadType, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0]), Buffer.from(payload)]);
  const head = Buffer.from([0x24, channel, 0, 0]);
  head.writeUInt16BE(rtp.length, 2);
  return Buffer.concat([head, rtp]);
}

const SDP = [
  'v=0',
  'm=video 0 RTP/AVP 96',
  'a=rtpmap:96 H264/90000',
  'a=fmtp:96 packetization-mode=1;profile-level-id=640032',
  'm=audio 0 RTP/AVP 97',
  'a=rtpmap:97 MPEG4-GENERIC/16000/1',
  '',
].join('\r\n');

test('an SDP is split into its media sections, each with its rtpmap and fmtp by payload type', () => {
  const [video, audio] = sdpSections(SDP);
  assert.deepEqual(video?.payloads, ['96']);
  assert.equal(video?.rtpmap.get('96'), 'H264/90000');
  assert.equal(video?.fmtp.get('96'), 'packetization-mode=1;profile-level-id=640032');
  assert.equal(audio?.media, 'audio');
  assert.equal(audio?.fmtp.size, 0);
});

test('a connection that carried no RTP has no summary', () => {
  assert.equal(new MediaTally().summary(), undefined);
});

test('H.264 packets are counted by what they start: parameter sets, keyframes, other pictures', () => {
  const tally = new MediaTally();
  tally.describe(SDP);
  tally.packet(frame(0, 96, [0x41, 0x9a, 0x00, 0x00]), 10);
  tally.packet(frame(0, 96, [0x18, 0, 2, 0x67, 0x64, 0, 2, 0x68, 0xee]), 500);
  tally.packet(frame(0, 96, [0x7c, 0x85, 0x88, 0x00]), 510);
  tally.packet(frame(0, 96, [0x7c, 0x05, 0x88, 0x00]), 520);
  tally.packet(frame(0, 96 | 0x80, [0x7c, 0x45, 0x88, 0x00]), 530);
  tally.packet(frame(2, 97, [0x00, 0x10, 0x0b, 0x40]), 540);
  tally.packet(Buffer.from([0x24, 1, 0, 8, 0x80, 200, 0, 1, 0, 0, 0, 0]), 550);
  assert.equal(
    tally.summary(),
    'channel 0 video H264/90000: 5 packets, 85 B, first payload opens 419a, 1 SPS, 1 PPS, 1 keyframe(s), the first after 510 ms, 1 other picture(s), 0 packet(s) missing, timestamp steps none, 0 backwards, longest silence 490 ms; ' +
      'channel 2 audio MPEG4-GENERIC/16000/1: 1 packets, 16 B, first payload opens 0010',
  );
});

test('a video stream that never starts a keyframe says so', () => {
  const tally = new MediaTally();
  tally.describe(SDP);
  tally.packet(frame(0, 96, [0x41, 0x9a, 0x00, 0x00]), 10);
  assert.match(tally.summary() ?? '', /0 SPS, 0 PPS, no keyframe, 1 other picture\(s\), /);
});

test('H.265 packets are counted the same way, with the VPS', () => {
  const tally = new MediaTally();
  tally.describe('m=video 0 RTP/AVP 96\r\na=rtpmap:96 H265/90000\r\n');
  tally.packet(frame(0, 96, [0x40, 0x01, 0x0c, 0x01]), 5);
  tally.packet(frame(0, 96, [0x42, 0x01, 0x01, 0x01]), 5);
  tally.packet(frame(0, 96, [0x44, 0x01, 0xc0, 0xf3]), 5);
  tally.packet(frame(0, 96, [0x62, 0x01, 0x93, 0xaf]), 6);
  tally.packet(frame(0, 96, [0x62, 0x01, 0x13, 0xaf]), 7);
  tally.packet(frame(0, 96, [0x02, 0x01, 0xd0, 0x00]), 40);
  assert.equal(
    tally.summary(),
    'channel 0 video H265/90000: 6 packets, 96 B, first payload opens 4001, 1 VPS, 1 SPS, 1 PPS, 1 keyframe(s), the first after 6 ms, 1 other picture(s), 0 packet(s) missing, timestamp steps none, 0 backwards, longest silence 33 ms',
  );
});

test('a payload type the SDP did not name is counted, and a packet cut off before its payload is not classified', () => {
  const tally = new MediaTally();
  tally.packet(frame(0, 35, [1, 2, 3, 4]).subarray(0, 10), 0);
  assert.equal(tally.summary(), 'channel 0 payload 35: 1 packets, 16 B, first payload opens unread');
});

test('each different SPS in the stream is named, also when the whole keyframe follows it in one unit', () => {
  const tally = new MediaTally();
  tally.describe(SDP);
  tally.packet(frame(0, 96, [0x3c, 0x87, 0x64, 0, 0x2a, 0, 0, 0, 1, 0x28, 0xee]), 10);
  tally.packet(frame(0, 96, [0x3c, 0x07, 0x99, 0x99]), 11);
  tally.packet(frame(0, 96, [0x27, 0x64, 0, 0x2a]), 20);
  tally.packet(frame(0, 96, [0x3c, 0x87, 0x64, 0, 0x33, 0, 0, 0, 1, 0x28, 0xee]), 30);
  assert.match(tally.summary() ?? '', /, SPS in the stream J2QAKg== from 10 ms then J2QAMw== from 30 ms$/);
});

test('a stream says how it was timed: packets missing, timestamp steps, steps back and the longest silence', () => {
  const tally = new MediaTally();
  tally.describe(SDP);
  const packet = (sequence: number, timestamp: number, atMs: number): void => {
    const f = frame(0, 96, [0x41, 0x9a, 0x00]);
    f.writeUInt16BE(sequence, 6);
    f.writeUInt32BE(timestamp, 8);
    tally.packet(f, atMs);
  };
  packet(65534, 0xffffffff - 2999, 0);
  packet(65535, 0xffffffff - 2999, 1);
  packet(0, 3000, 67);
  tally.packet(frame(0, 97, [0x00, 0x10, 0x0b, 0x40]), 100);
  packet(3, 12000, 400);
  packet(4, 11000, 410);
  assert.match(tally.summary() ?? '', /, 2 packet\(s\) missing, timestamp steps 6000–9000, 1 backwards, longest silence 333 ms$/);
});

test('the picture size is told when a stream starts and each time it changes', () => {
  const sizes: string[] = [];
  const tally = new MediaTally((width, height) => sizes.push(`${width}x${height}`));
  tally.describe(SDP);
  const full = Buffer.from('J2QAKq0AzoB4AiflmoCAgPgAAAMACAAAAwDxiYAD0JAAFuNv/+BQ', 'base64');
  const small = Buffer.from('J2QAKq0AzoCgL/lmoCAgPgAAAwACAAADADxiAAQPAAMLS//4FA==', 'base64');
  for (const sps of [full, full, small, small, full, full.subarray(0, 6)]) tally.packet(frame(0, 96, [...sps]), 0);
  assert.deepEqual(sizes, ['1920x1080', '640x360', '1920x1080']);
});
