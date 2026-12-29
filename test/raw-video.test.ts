import { createServer, type Server, type Socket } from 'node:net';
import type { AddressInfo } from 'node:net';
import { get, type IncomingMessage } from 'node:http';
import { networkInterfaces } from 'node:os';
import { afterEach, expect, test } from 'vitest';
import { AnnexB, RawVideo, rawCodec } from '../lib/raw-video.js';

const SPS = Buffer.from([0x67, 1, 2, 3]);
const PPS = Buffer.from([0x68, 4]);
const IDR = Buffer.concat([Buffer.from([0x65]), Buffer.alloc(40, 5)]);
const P = Buffer.from([0x41, 9, 9]);
const CODE = Buffer.from([0, 0, 0, 1]);
const annexB = (...nals: Buffer[]): Buffer => Buffer.concat(nals.flatMap((n) => [CODE, n]));

/** One interleaved frame carrying `payload`. */
function rtp(payload: Buffer, timestamp: number, marker = false, channel = 0): Buffer {
  const head = Buffer.alloc(16);
  head.set([0x24, channel], 0);
  head.writeUInt16BE(12 + payload.length, 2);
  head.set([0x80, 96 | (marker ? 0x80 : 0)], 4);
  head.writeUInt32BE(timestamp, 8);
  return Buffer.concat([head, payload]);
}

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const done of cleanups.splice(0).reverse()) await done();
});

/** A station that answers an RTSP session and hands its socket to `onPlay` on PLAY. */
async function station(onPlay: (socket: Socket, session: number) => void, encoding = 'H264/90000') {
  const requests: string[] = [];
  let sessions = 0;
  const sockets = new Set<Socket>();
  const sdp = `v=0\r\nm=audio 0 RTP/AVP 97\r\na=rtpmap:97 MPEG4-GENERIC/16000/1\r\na=control:track2\r\nm=video 0 RTP/AVP 96\r\na=rtpmap:96 ${encoding}\r\na=control:track1\r\n`;
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => undefined);
    socket.on('data', (chunk) => {
      const head = chunk.toString('latin1');
      requests.push(head);
      const method = head.split(' ')[0];
      const cseq = /CSeq: (\d+)/.exec(head)?.[1];
      const ok = `RTSP/1.0 200 OK\r\nCSeq: ${cseq}\r\n`;
      if (method === 'DESCRIBE') socket.write(`${ok}Content-Type: application/sdp\r\nContent-Length: ${sdp.length}\r\n\r\n${sdp}`);
      else if (method === 'SETUP') socket.write(`${ok}Session: abc;timeout=60\r\nTransport: RTP/AVP/TCP;interleaved=0-1\r\n\r\n`);
      else {
        socket.write(`${ok}\r\n`);
        if (method === 'PLAY') onPlay(socket, ++sessions);
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  cleanups.push(() => {
    for (const s of sockets) s.destroy();
    server.close();
  });
  return { url: `rtsp://user:pass@127.0.0.1:${(server.address() as AddressInfo).port}/live0`, requests };
}

const open = (url: string): Promise<IncomingMessage> =>
  new Promise((resolve, reject) => {
    const req = get(url, resolve).on('error', reject);
    cleanups.push(() => req.destroy());
  });

test('pictures are put together from single, aggregated and fragmented units, from the first parameter set on', () => {
  const out: Buffer[] = [];
  const pictures = new AnnexB((p) => out.push(p));
  pictures.packet(rtp(P, 1, true));
  const stapA = Buffer.concat([Buffer.from([0x78, 0, SPS.length]), SPS, Buffer.from([0, PPS.length]), PPS]);
  pictures.packet(rtp(stapA, 2));
  pictures.packet(rtp(Buffer.concat([Buffer.from([0x7c, 0x85]), IDR.subarray(1, 20)]), 2));
  pictures.packet(rtp(Buffer.concat([Buffer.from([0x7c, 0x45]), IDR.subarray(20)]), 2, true));
  pictures.packet(rtp(Buffer.from([0x06, 5]), 3));
  pictures.packet(rtp(P, 3));
  expect(out).toEqual([annexB(SPS, PPS, IDR)]);
  // No marker on that picture: the next timestamp ends it.
  pictures.packet(rtp(P, 4, true));
  expect(out).toEqual([annexB(SPS, PPS, IDR), annexB(P), annexB(P)]);
});

test('a picture sent behind an SEI as one unit is played without the SEI, whole or in fragments', () => {
  const out: Buffer[] = [];
  const pictures = new AnnexB((p) => out.push(p));
  pictures.packet(rtp(SPS, 1, true));
  const unit = Buffer.concat([Buffer.from([0x06, 5, 1, 7, 0x80]), CODE, P]);
  pictures.packet(rtp(unit, 2, true));
  pictures.packet(rtp(Buffer.concat([Buffer.from([0x1c, 0x86]), unit.subarray(1, 6)]), 3));
  pictures.packet(rtp(Buffer.concat([Buffer.from([0x1c, 0x46]), unit.subarray(6)]), 3, true));
  expect(out).toEqual([annexB(SPS), annexB(P), annexB(P)]);
});

test('only the video track is played, signed in as the address says, and a burst is written as separate pictures', async () => {
  const s = await station((socket) => {
    socket.write(Buffer.concat([rtp(SPS, 1), rtp(PPS, 1), rtp(IDR, 1, true), rtp(Buffer.from('audio'), 1, true, 2), rtp(P, 2, true), rtp(P, 3, true)]));
  });
  const raw = new RawVideo();
  cleanups.push(() => raw.close());
  const res = await open(await raw.serve(s.url));
  const chunks: Buffer[] = [];
  res.on('data', (c: Buffer) => chunks.push(c));
  await expect.poll(() => chunks.length).toBe(3);
  expect(chunks).toEqual([annexB(SPS, PPS, IDR), annexB(P), annexB(P)]);
  expect(s.requests.map((r) => r.split(' ').slice(0, 2).join(' ').replace(/:\d+/, ''))).toEqual([
    'DESCRIBE rtsp://127.0.0.1/live0',
    'SETUP rtsp://127.0.0.1/live0/track1',
    'PLAY rtsp://127.0.0.1/live0',
  ]);
  expect(s.requests.every((r) => r.includes(`Authorization: Basic ${Buffer.from('user:pass').toString('base64')}`))).toBe(true);
  expect(s.requests[2]).toContain('Session: abc\r\n');
});

test('pictures that arrive in bursts are written at the pace of the camera clock', async () => {
  // 15 pictures a second, sent as six at a time with 400 ms of nothing between them.
  const picture = (n: number): Buffer => rtp(P, 6000 * n, true);
  const s = await station((socket) => {
    socket.write(Buffer.concat([rtp(SPS, 0), rtp(IDR, 0, true)]));
    for (let burst = 0; burst < 4; burst++)
      setTimeout(() => socket.write(Buffer.concat([1, 2, 3, 4, 5, 6].map((n) => picture(burst * 6 + n)))), 400 * (burst + 1));
  });
  const raw = new RawVideo();
  cleanups.push(() => raw.close());
  const res = await open(await raw.serve(s.url));
  const at: number[] = [];
  res.on('data', () => at.push(Date.now()));
  await expect.poll(() => at.length, { timeout: 4000 }).toBe(25);
  // The first burst starts late; from there on every pause is covered.
  const gaps = at.slice(2).map((t, i) => t - at[i + 1]!);
  expect(Math.max(...gaps)).toBeLessThan(200);
  expect(Math.min(...gaps)).toBeGreaterThan(20);
});

test('a session the station ends is followed by the next in the same response, from its first keyframe', async () => {
  const s = await station((socket, session) => {
    if (session === 1) {
      socket.write(Buffer.concat([rtp(SPS, 1), rtp(IDR, 1, true)]));
      setTimeout(() => socket.resetAndDestroy(), 50);
    } else socket.write(Buffer.concat([rtp(P, 7, true), rtp(SPS, 8), rtp(IDR, 8, true)]));
  });
  const raw = new RawVideo();
  cleanups.push(() => raw.close());
  const res = await open(await raw.serve(s.url));
  let got = Buffer.alloc(0);
  res.on('data', (c: Buffer) => (got = Buffer.concat([got, c])));
  await expect.poll(() => raw.watching).toBe(true);
  await expect.poll(() => got, { timeout: 3000 }).toEqual(annexB(SPS, IDR, SPS, IDR));
  expect(raw.watching).toBe(true);
  res.destroy();
  await expect.poll(() => raw.watching).toBe(false);
});

const lan = Object.values(networkInterfaces()).flat().find((i) => i?.family === 'IPv4' && !i.internal)?.address;

test.skipIf(!lan)('the LAN reaches the video, at its own path only', async () => {
  const s = await station((socket) => socket.write(Buffer.concat([rtp(SPS, 1), rtp(IDR, 1, true)])));
  const raw = new RawVideo();
  cleanups.push(() => raw.close());
  const url = (await raw.serve(s.url)).replace('127.0.0.1', lan!);
  expect((await open(new URL('/', url).href)).statusCode).toBe(404);
  let got = Buffer.alloc(0);
  (await open(url)).on('data', (c: Buffer) => (got = Buffer.concat([got, c])));
  await expect.poll(() => got).toEqual(annexB(SPS, IDR));
});

test('another path is not served, and closing ends the player', async () => {
  const s = await station(() => undefined);
  const raw = new RawVideo();
  const url = await raw.serve(s.url);
  expect((await open(new URL('/other', url).href)).statusCode).toBe(404);
  const res = await open(url);
  const ended = new Promise((r) => res.on('close', r).on('error', () => undefined));
  res.resume();
  await raw.close();
  await ended;
  expect(raw.watching).toBe(false);
});

test('a player is let go once sessions keep bringing no picture', async () => {
  const s = await station(() => undefined, 'AV1/90000');
  const log: string[] = [];
  const raw = new RawVideo((...a) => log.push(a.join(' ')));
  cleanups.push(() => raw.close());
  const res = await open(await raw.serve(s.url));
  res.on('error', () => undefined).resume();
  await expect.poll(() => raw.watching, { timeout: 8000 }).toBe(false);
  expect(log.some((l) => l.includes('no H.264 or H.265 video; the player is let go'))).toBe(true);
}, 10_000);

test('a keyframe a HomeBase sends as one fragmented SPS unit comes out as its own units, also with a header extension and padding', () => {
  const out: Buffer[] = [];
  const pictures = new AnnexB((p) => out.push(p));
  const glued = annexB(SPS, PPS, IDR).subarray(4);
  pictures.packet(rtp(Buffer.concat([Buffer.from([0x7c, 0x87]), glued.subarray(1, 30)]), 1));
  const last = rtp(Buffer.concat([Buffer.from([0, 0, 0, 1, 9, 9, 9, 9, 0x7c, 0x47]), glued.subarray(30), Buffer.from([0, 2])]), 1, true);
  last[4] = 0xb0;
  pictures.packet(last);
  expect(out).toEqual([annexB(SPS, PPS, IDR)]);
});

test('a player that stopped reading is let go', async () => {
  const s = await station((socket) => {
    const slice = rtp(Buffer.concat([Buffer.from([0x65]), Buffer.alloc(60_000, 5)]), 1, true);
    socket.write(Buffer.concat([rtp(SPS, 1), ...Array.from({ length: 300 }, () => slice)]));
  });
  const raw = new RawVideo(undefined, 500);
  cleanups.push(() => raw.close());
  const res = await open(await raw.serve(s.url));
  res.on('error', () => undefined).pause();
  await expect.poll(() => raw.watching, { timeout: 8000 }).toBe(false);
}, 10_000);

test('the codec is read from the SDP, and one that cannot be served is left to RTSP', () => {
  const sdp = (encoding: string): string => `v=0\r\nm=audio 0 RTP/AVP 97\r\na=rtpmap:97 MPEG4-GENERIC/16000/1\r\nm=video 0 RTP/AVP 96\r\na=rtpmap:96 ${encoding}/90000\r\n`;
  expect([rawCodec(sdp('H265')), rawCodec(sdp('H264')), rawCodec(sdp('AV1')), rawCodec('')]).toEqual(['h265', 'h264', undefined, 'h264']);
});

test('an H.265 stream is served as Annex B from its VPS on, and named to the player and the device', async () => {
  const nal = (type: number, ...rest: number[]): Buffer => Buffer.from([type << 1, 1, ...rest]);
  const [vps, sps, pps, sei, slice] = [nal(32, 1), nal(33, 2), nal(34, 3), nal(39, 4), nal(1, 5)];
  const idr = nal(19, ...Array.from({ length: 40 }, () => 6));
  const sized = (n: Buffer): Buffer => Buffer.concat([Buffer.from([0, n.length]), n]);
  const s = await station((socket) => {
    socket.write(
      Buffer.concat([
        rtp(slice, 1, true),
        rtp(Buffer.concat([Buffer.from([48 << 1, 1]), sized(vps), sized(sps), sized(pps)]), 2),
        rtp(sei, 2),
        rtp(Buffer.concat([Buffer.from([49 << 1, 1, 0x80 | 19]), idr.subarray(2, 20)]), 2),
        rtp(Buffer.concat([Buffer.from([49 << 1, 1, 0x40 | 19]), idr.subarray(20)]), 2, true),
        rtp(slice, 3, true),
      ]),
    );
  }, 'H265/90000');
  const heard: string[] = [];
  const raw = new RawVideo(undefined, undefined, (codec) => heard.push(codec));
  cleanups.push(() => raw.close());
  const res = await open(await raw.serve(s.url, 'h265'));
  let got = Buffer.alloc(0);
  res.on('data', (c: Buffer) => (got = Buffer.concat([got, c])));
  await expect.poll(() => got).toEqual(annexB(vps, sps, pps, idr, slice));
  expect(res.headers['content-type']).toBe('video/H265');
  expect(heard).toEqual(['h265']);
});
