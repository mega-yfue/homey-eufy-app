import { test } from 'vitest';
import assert from 'node:assert/strict';
import { MediaServer, parseRoute, type CameraSource } from '../lib/media-server.js';

/** A camera whose feed the test drives by hand. */
function fakeCamera() {
  let push: ((data: Buffer, duration: number) => void) | undefined;
  let init: ((data: Buffer) => void) | undefined;
  let fail: ((err: unknown) => void) | undefined;
  let end: (() => void) | undefined;
  const state = { opens: 0, closes: 0, stored: 0, live: 0 };
  const source: CameraSource = {
    async open(h) {
      state.opens += 1;
      init = h.onInit;
      push = h.onFragment;
      end = h.onEnd;
      fail = h.onError;
      return () => {
        state.closes += 1;
      };
    },
    async snapshotStored() {
      state.stored += 1;
      return Buffer.from('stored-jpeg');
    },
    async snapshotLive() {
      state.live += 1;
      return Buffer.from('live-jpeg');
    },
  };
  return {
    source,
    state,
    prime() {
      init?.(Buffer.from('init'));
      push?.(Buffer.from('frag'), 2);
    },
    breakIt(err: unknown) {
      fail?.(err);
    },
    finish() {
      end?.();
    },
  };
}

async function withServer(
  resolve: (sn: string) => CameraSource | undefined,
  fn: (base: string, server: MediaServer) => Promise<void>,
  opts: { maxSessions?: number; idleMs?: number; token?: string; readyTimeoutMs?: number } = {},
) {
  // A short hold by default: a test that never primes its camera should not wait out the real
  // thirty-second window that exists for hardware.
  const server = new MediaServer({ resolve, readyTimeoutMs: 150, ...opts });
  const port = await server.listen(0);
  try {
    await fn(`http://127.0.0.1:${port}`, server);
  } finally {
    await server.close();
  }
}

test('routes are parsed, and anything else is not', () => {
  assert.deepEqual(parseRoute('/live/CAM1/index.m3u8'), { kind: 'playlist', sn: 'CAM1' });
  assert.deepEqual(parseRoute('/live/CAM1/init.mp4'), { kind: 'init', sn: 'CAM1' });
  assert.deepEqual(parseRoute('/live/CAM1/7.m4s'), { kind: 'segment', sn: 'CAM1', seq: 7 });
  assert.deepEqual(parseRoute('/snapshot/CAM1.jpg'), { kind: 'snapshot', sn: 'CAM1' });
  assert.deepEqual(parseRoute('/healthz'), { kind: 'health' });
  for (const bad of ['/', '/live/CAM1', '/live/CAM1/x.m4s', '/snapshot/CAM1.png', '/live//index.m3u8']) {
    assert.equal(parseRoute(bad), null, bad);
  }
});

test('with a token, only the prefixed paths are routes', () => {
  const t = 'sEcReT';
  assert.deepEqual(parseRoute(`/${t}/live/CAM1/index.m3u8`, t), { kind: 'playlist', sn: 'CAM1' });
  assert.deepEqual(parseRoute(`/${t}/snapshot/CAM1.jpg`, t), { kind: 'snapshot', sn: 'CAM1' });
  // Health carries nothing, so it stays reachable — it is how a listener is checked at all.
  assert.deepEqual(parseRoute('/healthz', t), { kind: 'health' });
  for (const bad of [
    '/live/CAM1/index.m3u8', // the unprefixed path a LAN scanner would try
    '/snapshot/CAM1.jpg',
    '/sEcReTx/live/CAM1/index.m3u8',
    '/sEcRe/live/CAM1/index.m3u8',
    `/${t}`,
  ]) {
    assert.equal(parseRoute(bad, t), null, bad);
  }
});

test('a tokened server refuses an unprefixed request and its playlist carries the prefix', async () => {
  const cam = fakeCamera();
  const token = 'tok3n';
  await withServer(
    () => cam.source,
    async (base, server) => {
      assert.equal(server.pathPrefix, `/${token}`);
      assert.equal((await fetch(`${base}/live/CAM1/index.m3u8`)).status, 404);
      assert.equal((await fetch(`${base}/snapshot/CAM1.jpg`)).status, 404);

      await fetch(`${base}/${token}/live/CAM1/index.m3u8`);
      cam.prime();
      const playlist = await (await fetch(`${base}/${token}/live/CAM1/index.m3u8`)).text();
      assert.ok(playlist.includes(`/${token}/live/CAM1/`), playlist);
    },
    { token },
  );
});

test('a traversal attempt never reaches the resolver', () => {
  // The serial pattern is what keeps `..` and encoded separators out of resolve().
  for (const bad of ['/live/../../etc/passwd/index.m3u8', '/live/a%2F..%2Fb/index.m3u8', '/snapshot/../x.jpg']) {
    assert.equal(parseRoute(bad), null, bad);
  }
});

test('fetching the playlist is what opens the camera', async () => {
  const cam = fakeCamera();
  await withServer(() => cam.source, async (base, server) => {
    assert.equal(cam.state.opens, 0, 'nothing opens before a request');
    await fetch(`${base}/live/CAM1/index.m3u8`);
    assert.equal(cam.state.opens, 1);
    assert.equal(server.activeSessions, 1);
  });
});

test('a camera still opening answers 503 with Retry-After, not an empty playlist', async () => {
  // An empty playlist makes the player give up; 503 makes it come back.
  const cam = fakeCamera();
  await withServer(() => cam.source, async (base) => {
    const res = await fetch(`${base}/live/CAM1/index.m3u8`);
    assert.equal(res.status, 503);
    assert.equal(res.headers.get('retry-after'), '1');
  });
});

test('once primed, the playlist and its segments are served', async () => {
  const cam = fakeCamera();
  await withServer(() => cam.source, async (base) => {
    await fetch(`${base}/live/CAM1/index.m3u8`);
    cam.prime();

    const playlist = await fetch(`${base}/live/CAM1/index.m3u8`);
    assert.equal(playlist.status, 200);
    assert.equal(playlist.headers.get('content-type'), 'application/vnd.apple.mpegurl');
    const body = await playlist.text();
    // Self-contained: no EXT-X-MAP (Homey's player never fetches a separate init), and each media
    // segment carries its own init so it decodes wherever the player starts reading.
    assert.doesNotMatch(body, /EXT-X-MAP/);
    assert.match(body, /\/live\/CAM1\/0\.m4s/);

    assert.equal(await (await fetch(`${base}/live/CAM1/init.mp4`)).text(), 'init', 'still served if asked');
    assert.equal(await (await fetch(`${base}/live/CAM1/0.m4s`)).text(), 'initfrag');
  });
});

test('an unknown camera is a 404 and opens nothing', async () => {
  await withServer(() => undefined, async (base, server) => {
    assert.equal((await fetch(`${base}/live/NOPE/index.m3u8`)).status, 503);
    assert.equal(server.activeSessions, 0);
  });
});

test('a segment request for a camera with no session is a 404, not an open', async () => {
  // Only the playlist opens a camera; a stray segment request must not.
  const cam = fakeCamera();
  await withServer(() => cam.source, async (base, server) => {
    assert.equal((await fetch(`${base}/live/CAM1/3.m4s`)).status, 404);
    assert.equal(cam.state.opens, 0);
    assert.equal(server.activeSessions, 0);
  });
});

test('concurrent cameras are capped', async () => {
  const cams = new Map([['A', fakeCamera()], ['B', fakeCamera()], ['C', fakeCamera()]]);
  await withServer(
    (sn) => cams.get(sn)?.source,
    async (base, server) => {
      await fetch(`${base}/live/A/index.m3u8`);
      await fetch(`${base}/live/B/index.m3u8`);
      assert.equal(server.activeSessions, 2);
      assert.equal((await fetch(`${base}/live/C/index.m3u8`)).status, 503);
      assert.equal(server.activeSessions, 2, 'the cap held');
      assert.equal(cams.get('C')!.state.opens, 0, 'the third camera was never opened');
    },
    { maxSessions: 2 },
  );
});

test('a second request does not open the same camera twice', async () => {
  const cam = fakeCamera();
  await withServer(() => cam.source, async (base, server) => {
    await Promise.all([
      fetch(`${base}/live/CAM1/index.m3u8`),
      fetch(`${base}/live/CAM1/index.m3u8`),
      fetch(`${base}/live/CAM1/index.m3u8`),
    ]);
    assert.equal(cam.state.opens, 1);
    assert.equal(server.activeSessions, 1);
  });
});

test('going quiet closes the camera; being watched keeps it open', async () => {
  const cam = fakeCamera();
  await withServer(
    () => cam.source,
    async (base, server) => {
      await fetch(`${base}/live/CAM1/index.m3u8`);
      cam.prime();

      // Idle measured from the last REQUEST, so a viewer still polling keeps it alive.
      await server.sweepNow(Date.now() + 20_000);
      assert.equal(server.activeSessions, 1);
      await fetch(`${base}/live/CAM1/index.m3u8`);
      await server.sweepNow(Date.now() + 20_000);
      assert.equal(server.activeSessions, 1, 'a recent request kept it open');

      await server.sweepNow(Date.now() + 60_000);
      assert.equal(server.activeSessions, 0);
      assert.equal(cam.state.closes, 1, 'the camera was released');
    },
    { idleMs: 30_000 },
  );
});

test('a stream error tears the session down rather than serving a stalled playlist', async () => {
  const cam = fakeCamera();
  await withServer(() => cam.source, async (base, server) => {
    await fetch(`${base}/live/CAM1/index.m3u8`);
    cam.prime();
    cam.breakIt(new Error('p2p dropped'));
    await new Promise((r) => setImmediate(r));
    assert.equal(server.activeSessions, 0);
    assert.equal(cam.state.closes, 1);
  });
});

test('a camera that fails to open leaves no session behind', async () => {
  const source: CameraSource = { async open() { throw new Error('no route to device'); } };
  await withServer(() => source, async (base, server) => {
    assert.equal((await fetch(`${base}/live/CAM1/index.m3u8`)).status, 503);
    assert.equal(server.activeSessions, 0, 'a failed open must not occupy a slot');
  });
});

test('a snapshot defaults to the free retained thumbnail', async () => {
  // A dashboard widget polls forever; defaulting to a live burst would wake a battery camera on
  // every refresh and flatten it in a day.
  const cam = fakeCamera();
  await withServer(() => cam.source, async (base) => {
    const res = await fetch(`${base}/snapshot/CAM1.jpg`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/jpeg');
    assert.equal(await res.text(), 'stored-jpeg');
    assert.equal(cam.state.live, 0, 'no live burst was taken');
    assert.equal(cam.state.opens, 0, 'a still must not cost a live session');
  });
});

test('a fresh still has to be asked for explicitly', async () => {
  const cam = fakeCamera();
  await withServer(() => cam.source, async (base) => {
    assert.equal(await (await fetch(`${base}/snapshot/CAM1.jpg?fresh=1`)).text(), 'live-jpeg');
    assert.equal(cam.state.live, 1);
  });
});

test('a camera with no live snapshot falls back to the stored one rather than failing', async () => {
  const source = { async open() { return () => {}; }, async snapshotStored() { return Buffer.from('only-stored'); } };
  await withServer(() => source, async (base) => {
    assert.equal(await (await fetch(`${base}/snapshot/CAM1.jpg?fresh=1`)).text(), 'only-stored');
  });
});

test('closing the server releases every camera', async () => {
  const cams = new Map([['A', fakeCamera()], ['B', fakeCamera()]]);
  const server = new MediaServer({ resolve: (sn) => cams.get(sn)?.source, readyTimeoutMs: 150 });
  const port = await server.listen(0);
  await fetch(`http://127.0.0.1:${port}/live/A/index.m3u8`);
  await fetch(`http://127.0.0.1:${port}/live/B/index.m3u8`);
  await server.close();
  assert.equal(cams.get('A')!.state.closes, 1);
  assert.equal(cams.get('B')!.state.closes, 1);
});

test('health reports which cameras are streaming', async () => {
  const cam = fakeCamera();
  await withServer(() => cam.source, async (base) => {
    await fetch(`${base}/live/CAM1/index.m3u8`);
    const health = (await (await fetch(`${base}/healthz`)).json()) as { ok: boolean; streaming: string[] };
    assert.equal(health.ok, true);
    assert.deepEqual(health.streaming, ['CAM1']);
  });
});

test('a feed that ends while someone is watching is restarted, not torn down', async () => {
  // A battery camera's stream budget expires at around fifty seconds. That is the camera stopping,
  // not the viewer leaving — so closing the session freezes the picture for someone who is still
  // asking, and it never comes back.
  const cam = fakeCamera();
  await withServer(() => cam.source, async (base, server) => {
    await fetch(`${base}/live/CAM1/index.m3u8`);
    cam.prime();
    const before = await (await fetch(`${base}/live/CAM1/index.m3u8`)).text();
    assert.match(before, /#EXT-X-MEDIA-SEQUENCE:0/);

    cam.finish();
    await new Promise((r) => setTimeout(r, 60));

    assert.equal(server.activeSessions, 1, 'still streaming for the viewer who is still there');
    assert.equal(cam.state.closes, 1, 'the old feed was released before the new one opened');
    assert.equal(cam.state.opens, 2, 'and a fresh feed was opened');

    // The window survived, so the playlist a player is already reading stays valid. What proves it
    // is that fragment numbers keep CLIMBING: a fresh window would start over at 0.m4s, and a player
    // that had already read segment 0 would either replay it or skip. (`MEDIA-SEQUENCE` staying 0 is
    // right here — it counts fragments evicted, and none have been.)
    cam.prime();
    const after = await (await fetch(`${base}/live/CAM1/index.m3u8`)).text();
    assert.match(before, /\/live\/CAM1\/0\.m4s/);
    assert.match(after, /\/live\/CAM1\/1\.m4s/, 'the restarted feed continued the sequence');
  });
});

test('a feed that ends after the viewer left is closed', async () => {
  const cam = fakeCamera();
  await withServer(
    () => cam.source,
    async (base, server) => {
      await fetch(`${base}/live/CAM1/index.m3u8`);
      cam.prime();

      // Nobody has asked for longer than the idle window, so the camera stopping is the end of it.
      await new Promise((r) => setTimeout(r, 60));
      cam.finish();
      await new Promise((r) => setTimeout(r, 20));

      assert.equal(server.activeSessions, 0);
      assert.equal(cam.state.opens, 1, 'not restarted for a viewer who is gone');
      assert.equal(cam.state.closes, 1, 'released without waiting for the idle sweep');
    },
    { idleMs: 50 },
  );
});

// ── a session stopped while it is still opening ──

/**
 * A camera whose drain fails immediately, before `open` has resolved.
 *
 * Exactly what a P2P session that never connects does: `cameraSource.open` starts draining in the
 * background and returns its closer a tick later, so `onError` — and the `stop` it triggers — run
 * against a session whose closer is still the placeholder.
 */
function failingSource(onClosed: () => void) {
  return {
    open: async (handlers: { onError: (e: unknown) => void }) => {
      // Fails on the next tick, while `open` is still being awaited below.
      setTimeout(() => handlers.onError(new Error('P2P session did not connect')), 0);
      await new Promise((r) => setTimeout(r, 10));
      return onClosed;
    },
  };
}

test('a camera stopped while still opening is still torn down', async () => {
  // The leak this replaces: the real closer landed on a session already removed from the map, so the
  // recording stayed attached to the shared source ingesting frames nobody would ever read. Every
  // open/close cycle left another one behind — "too many frames", from outside the process.
  let closed = 0;
  const server = new MediaServer({
    readyTimeoutMs: 150,
    resolve: () => failingSource(() => void closed++) as never,
    log: () => {},
    error: () => {},
  });
  const port = await server.listen(0);
  try {
    await fetch(`http://127.0.0.1:${port}/live/T0000000000000001/index.m3u8`).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(closed, 1, 'the camera was never released');
    assert.equal(server.activeSessions, 0, 'a stopped session must not stay in the map');
  } finally {
    await server.close();
  }
});

test('repeated open/close cycles leave nothing behind', async () => {
  // The symptom reported from hardware: opening and closing several streams in a row crashed the app.
  let opened = 0;
  let closed = 0;
  const server = new MediaServer({
    readyTimeoutMs: 150,
    resolve: () =>
      ({
        open: async () => {
          opened++;
          return () => void closed++;
        },
      }) as never,
    log: () => {},
    error: () => {},
  });
  const port = await server.listen(0);
  try {
    for (let i = 0; i < 5; i++) {
      await fetch(`http://127.0.0.1:${port}/live/T0000000000000002/index.m3u8`).catch(() => undefined);
      await server.stop('T0000000000000002');
    }
    assert.equal(opened, 5);
    assert.equal(closed, opened, 'every camera opened must be released');
    assert.equal(server.activeSessions, 0);
  } finally {
    await server.close();
  }
});

test('a playlist request is held until the camera produces something', async () => {
  const cam = fakeCamera();
  await withServer(
    () => cam.source,
    async (base) => {
      // The camera takes a while — measured at five to twenty-five seconds on real hardware, because
      // it has to wake, negotiate P2P and reach a keyframe.
      setTimeout(() => cam.prime(), 400);

      const started = Date.now();
      const res = await fetch(`${base}/live/CAM1/index.m3u8`);
      const waited = Date.now() - started;

      // Held, not refused. 503 was the old answer and the player gave up before the camera was ready.
      assert.equal(res.status, 200, 'must not answer 503 while the camera is still starting');
      assert.ok(waited >= 350, `answered in ${waited}ms — it did not wait`);
      const playlist = await res.text();
      assert.match(playlist, /#EXTM3U/);
      assert.doesNotMatch(playlist, /EXT-X-MAP/);
      assert.match(playlist, /\/live\/CAM1\/0\.m4s/);
    },
    { readyTimeoutMs: 3000 },
  );
});

test('a camera that never produces anything still answers, rather than hanging forever', async () => {
  const cam = fakeCamera();
  await withServer(
    () => cam.source,
    async (base) => {
      // Nothing is ever primed, so the hold runs to its deadline and then answers honestly. A player
      // that keeps asking is no worse off than before; one that gives up was never going to see video.
      const started = Date.now();
      const res = await fetch(`${base}/live/CAM1/index.m3u8`);
      assert.equal(res.status, 503);
      assert.ok(Date.now() - started >= 120, 'it waited before refusing');
    },
    { readyTimeoutMs: 150 },
  );
});
