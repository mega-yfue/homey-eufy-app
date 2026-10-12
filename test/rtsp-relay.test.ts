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
