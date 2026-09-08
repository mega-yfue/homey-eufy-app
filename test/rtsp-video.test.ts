import { test } from 'vitest';
import assert from 'node:assert/strict';
import { RtspPublication, splitAddress, type RtspCapability } from '../lib/rtsp-video.js';
import type { TimeoutClock } from '../lib/with-timeout.js';

/** A clock whose pending timer the test can fire by hand, so an op timeout costs no wall time. */
function fakeClock(): TimeoutClock & { fire: () => void } {
  let pending: (() => void) | undefined;
  return {
    setTimeout: (fn) => {
      pending = fn;
      return 1;
    },
    clearTimeout: () => {
      pending = undefined;
    },
    fire: () => pending?.(),
  };
}

/** A promise that never settles — an SDK command to a camera that never finishes connecting. */
function hang<T>(): Promise<T> {
  return new Promise<T>(() => {});
}

/** A camera whose publish switch, withdraw and credential write the test can watch. */
function fakeCamera(startPublished = false) {
  const calls = { publish: 0, withdraw: 0, requireAuth: 0 };
  let published = startPublished;
  let scheme: string | undefined;
  const rtsp: RtspCapability = {
    async publish() {
      calls.publish += 1;
      published = true;
    },
    async withdraw() {
      calls.withdraw += 1;
      published = false;
    },
    async requireAuth(_username, _password, s) {
      calls.requireAuth += 1;
      scheme = s;
    },
  };
  return { rtsp, calls, isPublished: () => published, scheme: () => scheme };
}

/** A clock the test moves by hand, so an idle window costs no wall time. */
function clock() {
  let t = 1_000;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

const CREDS = { username: 'camuser', password: 'campass' };
const HOST = '10.0.0.5';
const SERVED = 'rtsp://camuser:campass@10.0.0.5:554/live0';

function build(
  cam: ReturnType<typeof fakeCamera>,
  opts: {
    lanIp?: () => Promise<string | undefined>;
    path?: () => string | undefined;
    servedPath?: string | undefined;
    idleMs?: number;
    time?: ReturnType<typeof clock>;
    clock?: TimeoutClock;
    probe?: (host: string, path: string, o?: { port?: number; credentials?: unknown }) => Promise<number | undefined>;
  } = {},
) {
  const time = opts.time ?? clock();
  const servedPath = 'servedPath' in opts ? opts.servedPath : '/live0';
  const publication = new RtspPublication({
    rtsp: cam.rtsp,
    credentials: CREDS,
    lanIp: opts.lanIp ?? (async () => HOST),
    path: opts.path,
    isPublished: () => cam.isPublished(),
    idleMs: opts.idleMs,
    now: time.now,
    wait: async () => {},
    ...(opts.clock ? { clock: opts.clock } : {}),
    // The camera serves only once published, and only on its one served path — a good stand-in for a
    // DESCRIBE: 200 when it is up and the path matches, 404 otherwise.
    probe:
      opts.probe ??
      (async (_host, path) => (cam.isPublished() && servedPath !== undefined && path === servedPath ? 200 : 404)),
  });
  return { publication, time };
}

test('an off camera is published under the app credentials, and the assembled URL is served', async () => {
  const cam = fakeCamera(false);
  const { publication } = build(cam);

  assert.equal(await publication.url(), SERVED, 'rtsp://<creds>@<lan-ip>:554/<discovered path>');
  assert.equal(cam.calls.publish, 1, 'a camera that was off is enabled');
  assert.equal(cam.calls.requireAuth, 1, 'and the app writes its own credentials');
  assert.equal(cam.scheme(), 'basic', 'Basic, so the player authenticates from the URL alone');

  // A second viewer reuses the proven endpoint rather than re-publishing.
  assert.equal(await publication.url(), SERVED);
  assert.equal(cam.calls.publish, 1);
});

test('a camera the vendor app already published keeps its switch, but still gets the app credentials', async () => {
  const cam = fakeCamera(true);
  const { publication, time } = build(cam, { idleMs: 3000 });

  assert.equal(await publication.url(), SERVED);
  assert.equal(cam.calls.publish, 0, 'a running switch is not re-written');
  assert.equal(cam.calls.requireAuth, 1, 'but the app writes its own credentials so it knows the pair');

  // Idle: a switch we did not turn on is not ours to turn off.
  time.advance(4000);
  await new Promise((r) => setTimeout(r, 1200));
  assert.equal(cam.calls.withdraw, 0);
  await publication.release();
  assert.equal(cam.calls.withdraw, 0);
});

test('the URL carries the app-owned credentials, so the player needs nothing else', async () => {
  const cam = fakeCamera(false);
  const { publication } = build(cam);
  const url = await publication.url();
  assert.ok(url?.startsWith('rtsp://camuser:campass@'), `credentials are embedded: ${url}`);
});

test('a camera we enabled is withdrawn when nobody is watching', async () => {
  const cam = fakeCamera(false);
  const { publication, time } = build(cam, { idleMs: 3000 });

  await publication.url();
  assert.equal(publication.isPublished, true);
  time.advance(4000);
  await new Promise((r) => setTimeout(r, 1200));
  assert.equal(cam.calls.withdraw, 1, 'a switch we turned on is ours to turn off');
  assert.equal(publication.isPublished, false);
  await publication.release();
});

test('two viewers opening at once enable the camera once', async () => {
  const cam = fakeCamera(false);
  const { publication } = build(cam);
  const urls = await Promise.all([publication.url(), publication.url(), publication.url()]);
  assert.deepEqual(new Set(urls), new Set([SERVED]));
  assert.equal(cam.calls.publish, 1);
});

test('no LAN address means no RTSP, and a camera we enabled to try is withdrawn again', async () => {
  const cam = fakeCamera(false);
  const { publication } = build(cam, { lanIp: async () => undefined });

  assert.equal(await publication.url(), undefined, 'no address to build a URL from → no live video');
  assert.equal(cam.calls.withdraw, 1, 'and the switch we turned on trying is turned back off');
  assert.equal(publication.isPublished, false);
});

test('no served path means no RTSP, and the camera is withdrawn', async () => {
  const cam = fakeCamera(false);
  // Publishes, but nothing answers a DESCRIBE on any candidate path.
  const { publication } = build(cam, { servedPath: undefined });

  assert.equal(await publication.url(), undefined);
  assert.equal(cam.calls.publish, 1, 'we enabled it to probe');
  assert.equal(cam.calls.withdraw, 1, 'and turned it back off when nothing served');
  assert.equal(publication.isPublished, false);
});

test('a user-supplied path is the only candidate tried, and is still confirmed', async () => {
  const cam = fakeCamera(false);
  const tried: string[] = [];
  const { publication } = build(cam, {
    path: () => '/custom',
    probe: async (_host, path) => {
      tried.push(path);
      return cam.isPublished() && path === '/custom' ? 200 : 404;
    },
  });

  assert.equal(await publication.url(), 'rtsp://camuser:campass@10.0.0.5:554/custom');
  assert.ok(tried.every((p) => p === '/custom'), `only the supplied path was probed: ${[...new Set(tried)].join(', ')}`);
});

/** Let all pending microtasks drain, so a suspended resolve() has reached its next op bound. */
const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

test('a publish that never returns is timed out, and the camera we turned on is withdrawn', async () => {
  // The overnight battery-drain bug: the device turns RTSP on, but the P2P publish command never
  // resolves. The switch is claimed up front and the op is bounded, so it is withdrawn regardless.
  const calls = { publish: 0, withdraw: 0, requireAuth: 0 };
  let published = false;
  const rtsp: RtspCapability = {
    publish() {
      calls.publish += 1;
      published = true; // the device DID turn on…
      return hang(); // …but the command never resolves
    },
    async withdraw() {
      calls.withdraw += 1;
      published = false;
    },
    async requireAuth() {
      calls.requireAuth += 1;
    },
  };
  const ck = fakeClock();
  const publication = new RtspPublication({
    rtsp,
    credentials: CREDS,
    lanIp: async () => HOST,
    isPublished: () => published,
    now: () => 1000,
    wait: async () => {},
    clock: ck,
    probe: async () => 200,
  });

  const urlPromise = publication.url();
  await flush();
  ck.fire(); // the publish bound elapses
  assert.equal(await urlPromise, undefined, 'a hung publish yields no URL rather than hanging forever');
  assert.equal(calls.publish, 1);
  assert.equal(calls.withdraw, 1, 'the switch we turned on is withdrawn even though publish never returned');
  assert.equal(publication.isPublished, false);
});

test('a camera with no URL is not re-published on every ask — it is answered from memory', async () => {
  // Homey asks for a URL far more often than a camera changes its mind about having one. Every ask
  // that got through ran a publish plus path discovery; the backoff answers "still no" for free.
  const cam = fakeCamera(false);
  const { publication, time } = build(cam, { servedPath: undefined });

  assert.equal(await publication.url(), undefined);
  const publishesAfterFirst = cam.calls.publish;

  for (let i = 0; i < 5; i++) assert.equal(await publication.url(), undefined);
  assert.equal(cam.calls.publish, publishesAfterFirst, 'no further publishes inside the backoff');

  // Once the backoff is past, the camera is given another chance — it may have come back.
  time.advance(5 * 60_000 + 1);
  await publication.url();
  assert.ok(cam.calls.publish > publishesAfterFirst, 'the camera is tried again once the backoff has passed');
});

test('an address may carry a port, since a user pointing at one may not mean 554', () => {
  assert.deepEqual(splitAddress('10.0.0.5'), ['10.0.0.5', 554]);
  assert.deepEqual(splitAddress('10.0.0.5:8554'), ['10.0.0.5', 8554]);
  assert.deepEqual(splitAddress('10.0.0.5:'), ['10.0.0.5:', 554]);
  assert.deepEqual(splitAddress('10.0.0.5:nonsense'), ['10.0.0.5:nonsense', 554]);
});
