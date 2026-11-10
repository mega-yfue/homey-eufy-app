import { test } from 'vitest';
import assert from 'node:assert/strict';
import { createServer, connect, type AddressInfo, type Socket } from 'node:net';
import { RtspRelay } from '../lib/rtsp-relay.js';

/** A stand-in station on loopback that echoes what it receives, prefixed. */
async function echoStation(): Promise<{ port: number; close: () => Promise<void> }> {
  const sockets = new Set<Socket>();
  const server = createServer((s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
    s.on('data', (d) => s.write(`station:${d.toString()}`));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return {
    port: (server.address() as AddressInfo).port,
    close: () =>
      new Promise<void>((r) => {
        for (const s of sockets) s.destroy();
        server.close(() => r());
      }),
  };
}

const settle = () => new Promise((r) => setTimeout(r, 30));

test('the relay keeps the credentials and path, swaps in its own loopback address, and pipes bytes both ways', async () => {
  const station = await echoStation();
  const relay = new RtspRelay();
  const served = new URL(await relay.serve(`rtsp://user:pass@127.0.0.1:${station.port}/live0`));
  assert.equal(served.hostname, '127.0.0.1');
  assert.notEqual(Number(served.port), station.port);
  assert.equal(served.username, 'user');
  assert.equal(served.pathname, '/live0');

  const viewer = connect(Number(served.port), '127.0.0.1');
  const reply = new Promise<string>((r) => viewer.once('data', (d) => r(d.toString())));
  viewer.write('OPTIONS');
  assert.equal(await reply, 'station:OPTIONS');
  viewer.destroy();
  await relay.close();
  await station.close();
});

test('a viewer counts as watching for exactly as long as its connection is open', async () => {
  const station = await echoStation();
  const counts: number[] = [];
  const relay = new RtspRelay({ onViewers: (n) => counts.push(n) });
  const served = new URL(await relay.serve(`rtsp://127.0.0.1:${station.port}/live0`));
  assert.equal(relay.watching, false);

  const viewer = connect(Number(served.port), '127.0.0.1');
  await settle();
  assert.equal(relay.watching, true);

  viewer.destroy();
  await settle();
  assert.equal(relay.watching, false);
  assert.deepEqual(counts, [1, 0]);
  await relay.close();
  await station.close();
});

test('a station that drops the connection ends the viewer too, so it is not counted as watching', async () => {
  const station = await echoStation();
  const relay = new RtspRelay();
  const served = new URL(await relay.serve(`rtsp://127.0.0.1:${station.port}/live0`));
  const viewer = connect(Number(served.port), '127.0.0.1');
  const ended = new Promise<void>((r) => viewer.on('close', () => r()));
  await settle();
  await station.close();
  await ended;
  assert.equal(relay.watching, false);
  await relay.close();
});

test('a leaving viewer is logged with the side that ended it, both opening lines, and the bytes each way', async () => {
  const station = await echoStation();
  const lines: string[] = [];
  const relay = new RtspRelay({ log: (...args) => lines.push(args.join(' ')) });
  const served = new URL(await relay.serve(`rtsp://127.0.0.1:${station.port}/live0`));
  const viewer = connect(Number(served.port), '127.0.0.1');
  const reply = new Promise<void>((r) => viewer.once('data', () => r()));
  viewer.write('DESCRIBE rtsp://user:pass@127.0.0.1/live0 RTSP/1.0\r\nRequire: www.onvif.org/ver20/backchannel\r\n\r\n');
  await reply;
  viewer.end();
  await settle();
  const left = lines.find((l) => l.includes('viewer left'));
  assert.ok(left, 'a leave record');
  assert.match(left, /viewer left \(0 open\): viewer closed;/);
  assert.match(left, /asked "DESCRIBE rtsp:\/\/\*\*\*@127\.0\.0\.1\/live0 RTSP\/1\.0 \| Require: www\.onvif\.org\/ver20\/backchannel"/);
  assert.match(left, /answered "station:DESCRIBE rtsp:\/\/\*\*\*@127\.0\.0\.1\/live0 RTSP\/1\.0 \| Require: /);
  assert.doesNotMatch(left, /pass/);
  assert.match(left, /\d+ B up, \d+ B down in \d+ ms/);
  await relay.close();
  await station.close();
});

test('a station that resets the connection is named as the side that ended it', async () => {
  const resets = createServer((s) => s.once('data', () => s.resetAndDestroy()));
  await new Promise<void>((r) => resets.listen(0, '127.0.0.1', () => r()));
  const lines: string[] = [];
  const relay = new RtspRelay({ log: (...args) => lines.push(args.join(' ')) });
  const served = new URL(await relay.serve(`rtsp://127.0.0.1:${(resets.address() as AddressInfo).port}/live0`));
  const viewer = connect(Number(served.port), '127.0.0.1');
  viewer.on('error', () => undefined);
  const ended = new Promise<void>((r) => viewer.on('close', () => r()));
  viewer.write('OPTIONS rtsp://127.0.0.1/live0 RTSP/1.0\r\n\r\n');
  await ended;
  await settle();
  const left = lines.find((l) => l.includes('viewer left'));
  assert.ok(left, 'a leave record');
  assert.match(left, /: station read ECONNRESET; asked "OPTIONS rtsp:\/\/127\.0\.0\.1\/live0 RTSP\/1\.0", answered nothing; \d+ B up, 0 B down/);
  await relay.close();
  await new Promise<void>((r) => resets.close(() => r()));
});

/** A stand-in station that answers each connection with `respond`, then resets it. */
async function resettingStation(respond: (s: Socket) => void) {
  const server = createServer((s) => {
    s.on('error', () => undefined);
    s.once('data', () => {
      respond(s);
      setTimeout(() => s.resetAndDestroy(), 20);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return {
    port: (server.address() as AddressInfo).port,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

/** Connect a viewer, send one request, and resolve once the relay has ended its connection. */
async function oneRequest(port: number): Promise<void> {
  const viewer = connect(port, '127.0.0.1');
  viewer.on('error', () => undefined);
  viewer.resume();
  const ended = new Promise<void>((r) => viewer.on('close', () => r()));
  viewer.write('DESCRIBE rtsp://127.0.0.1/live0 RTSP/1.0\r\n\r\n');
  await ended;
  await settle();
}

test('a station answering 404 is reported as not serving the stream', async () => {
  const station = await resettingStation((s) => s.write('RTSP/1.0 404 Stream Not Found\r\n\r\n'));
  const ends: string[] = [];
  const relay = new RtspRelay({ onStationEnded: (why) => ends.push(why) });
  const served = new URL(await relay.serve(`rtsp://127.0.0.1:${station.port}/live0`));
  await oneRequest(Number(served.port));
  assert.deepEqual(ends, ['not-serving']);
  await relay.close();
  await station.close();
});

test('a station resetting a stream it was serving is reported as having ended it', async () => {
  const station = await resettingStation((s) => {
    s.write('RTSP/1.0 200 OK\r\n\r\n');
    s.write(Buffer.alloc(128 * 1024));
  });
  const ends: string[] = [];
  const relay = new RtspRelay({ onStationEnded: (why) => ends.push(why) });
  const served = new URL(await relay.serve(`rtsp://127.0.0.1:${station.port}/live0`));
  await oneRequest(Number(served.port));
  assert.deepEqual(ends, ['stream-ended']);
  await relay.close();
  await station.close();
});

test('a viewer leaving, or a station resetting before any media, reports nothing', async () => {
  const ends: string[] = [];
  const echo = await echoStation();
  const relay = new RtspRelay({ onStationEnded: (why) => ends.push(why) });
  const served = new URL(await relay.serve(`rtsp://127.0.0.1:${echo.port}/live0`));
  const viewer = connect(Number(served.port), '127.0.0.1');
  const reply = new Promise<void>((r) => viewer.once('data', () => r()));
  viewer.write('OPTIONS');
  await reply;
  viewer.destroy();
  await settle();
  await relay.close();
  await echo.close();

  const unauthorized = await resettingStation((s) => s.write('RTSP/1.0 401 Unauthorized\r\n\r\n'));
  const second = new URL(await relay.serve(`rtsp://127.0.0.1:${unauthorized.port}/live0`));
  await oneRequest(Number(second.port));
  assert.deepEqual(ends, []);
  await relay.close();
  await unauthorized.close();
});
