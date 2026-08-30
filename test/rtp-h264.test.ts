import { test } from 'vitest';
import assert from 'node:assert/strict';
import { MAX_PAYLOAD, naluns, packetize } from '../lib/rtp-h264.js';

const startCode = Buffer.from([0, 0, 0, 1]);
const nalu = (type: number, size: number) => Buffer.concat([Buffer.from([type | 0x60]), Buffer.alloc(size - 1, 0xab)]);

test('an access unit splits into its NALUs, whichever start code the camera used', () => {
  const au = Buffer.concat([
    startCode, nalu(7, 10),                      // SPS, 4-byte code
    Buffer.from([0, 0, 1]), nalu(8, 6),          // PPS, 3-byte code
    startCode, nalu(5, 40),                      // IDR
  ]);
  const units = naluns(au);
  assert.equal(units.length, 3);
  assert.deepEqual(units.map((u) => u[0]! & 0x1f), [7, 8, 5]);
  assert.deepEqual(units.map((u) => u.length), [10, 6, 40]);
});

test('a small NALU rides as a single-NAL packet, and only the last in the AU is marked', () => {
  const au = Buffer.concat([startCode, nalu(7, 10), startCode, nalu(5, 20)]);
  const packets = packetize(au);
  assert.equal(packets.length, 2);
  assert.equal(packets[0]!.last, false);
  assert.equal(packets[1]!.last, true, 'the marker bit means end of frame, so exactly the last packet');
  assert.equal(packets[1]!.payload[0]! & 0x1f, 5, 'a single-NAL payload IS the NALU');
});

test('a big NALU fragments as FU-A and reassembles to the original', () => {
  const big = nalu(5, 5000);
  const packets = packetize(Buffer.concat([startCode, big]), 1200);
  assert.ok(packets.length > 3);

  for (const [i, p] of packets.entries()) {
    assert.equal(p.payload[0]! & 0x1f, 28, 'every fragment is type 28 (FU-A)');
    assert.equal(p.payload[0]! & 0x60, big[0]! & 0x60, 'NRI is preserved');
    const fu = p.payload[1]!;
    assert.equal((fu & 0x80) !== 0, i === 0, 'start bit exactly on the first');
    assert.equal((fu & 0x40) !== 0, i === packets.length - 1, 'end bit exactly on the last');
    assert.equal(fu & 0x1f, 5, 'the original type rides in the FU header');
    assert.ok(p.payload.length <= 1200, 'every fragment respects the budget');
  }
  assert.equal(packets.at(-1)!.last, true);

  // Reassembly: header byte reconstructed from indicator NRI + FU type, then the bodies in order.
  const rebuilt = Buffer.concat([
    Buffer.from([(packets[0]!.payload[0]! & 0x60) | (packets[0]!.payload[1]! & 0x1f)]),
    ...packets.map((p) => p.payload.subarray(2)),
  ]);
  assert.ok(rebuilt.equals(big), 'fragmentation must be lossless');
});

test('the default budget leaves room for the headers a real network adds', () => {
  assert.ok(MAX_PAYLOAD <= 1200);
  for (const p of packetize(Buffer.concat([startCode, nalu(5, 100_000)]))) {
    assert.ok(p.payload.length <= MAX_PAYLOAD);
  }
});
