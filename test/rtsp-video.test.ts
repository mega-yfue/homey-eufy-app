import { test } from 'vitest';
import assert from 'node:assert/strict';
import { RtspPublication, splitAddress, type RtspCapability } from '../lib/rtsp-video.js';

/** A camera whose publish switch the test can watch. */
function fakeCamera(startPublished = false) {
  const calls = { publish: 0, withdraw: 0 };
  let published = startPublished;
  const rtsp: RtspCapability = {
    async publish() {
      calls.publish += 1;
      published = true;
    },
    async withdraw() {
      calls.withdraw += 1;
      published = false;
    },
  };
  return { rtsp, calls, isPublished: () => published };
}

/** A clock the test moves by hand, so an idle window costs no wall time. */
function clock() {
  let t = 1_000;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

const DEVICE_URL = 'rtsp://deviceuser:devicepass@10.0.0.5/live0';

function build(
  cam: ReturnType<typeof fakeCamera>,
  opts: {
    reportedUrl?: () => Promise<string | undefined>;
    served?: (host: string, path: string, creds?: { username: string; password: string }) => number | undefined;
    idleMs?: number;
    time?: ReturnType<typeof clock>;
  } = {},
) {
  const time = opts.time ?? clock();
  const publication = new RtspPublication({
    rtsp: cam.rtsp,
    reportedUrl: opts.reportedUrl ?? (async () => DEVICE_URL),
    isPublished: () => cam.isPublished(),
    idleMs: opts.idleMs,
    now: time.now,
    wait: async () => {},
    probe: async (host, path, o) =>
      // The device serves only once RTSP is published, and only its own credentials authenticate.
      cam.isPublished()
        ? (opts.served ?? ((_h, p, c) => (p === '/live0' && c?.username === 'deviceuser' ? 200 : 401)))(host, path, o?.credentials)
        : 404,
  });
  return { publication, time };
}

test('an off camera is enabled, and the device-reported URL is served verbatim', async () => {
  const cam = fakeCamera(false);
  const { publication } = build(cam);

  assert.equal(await publication.url(), DEVICE_URL, 'the device URL, with the device credentials');
  assert.equal(cam.calls.publish, 1, 'a camera that was off is enabled');

  // A second viewer reuses the adopted URL rather than re-enabling.
  assert.equal(await publication.url(), DEVICE_URL);
  assert.equal(cam.calls.publish, 1);
});

test('a camera the vendor app already published keeps its switch, and is never withdrawn', async () => {
  const cam = fakeCamera(true);
  const { publication, time } = build(cam, { idleMs: 3000 });

  assert.equal(await publication.url(), DEVICE_URL);
  assert.equal(cam.calls.publish, 0, 'a running switch is not re-written');

  // Idle: a switch we did not turn on is not ours to turn off.
  time.advance(4000);
  await new Promise((r) => setTimeout(r, 1200));
  assert.equal(cam.calls.withdraw, 0);
  await publication.release();
  assert.equal(cam.calls.withdraw, 0);
});

test('the app never writes credentials — the capability has no requireAuth at all', () => {
  const cam = fakeCamera();
  // A compile-and-shape check: RtspCapability is publish + withdraw only.
  assert.deepEqual(Object.keys(cam.rtsp).sort(), ['publish', 'withdraw']);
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
  assert.deepEqual(new Set(urls), new Set([DEVICE_URL]));
  assert.equal(cam.calls.publish, 1);
});

test('no readable device URL means no RTSP, and a camera we enabled is withdrawn again', async () => {
  const cam = fakeCamera(false);
  const { publication } = build(cam, { reportedUrl: async () => undefined });

  assert.equal(await publication.url(), undefined, 'nothing to serve → fall back to HLS');
  // We enabled it to try; with no URL to build, we withdraw what we turned on.
  assert.equal(cam.calls.publish, 1);
  assert.equal(cam.calls.withdraw, 1);
  assert.equal(publication.isPublished, false);
});

test('a reported URL whose credentials do not authenticate is not served', async () => {
  const cam = fakeCamera(true);
  // The record handed a stale pair; the device enforces a different one, so the DESCRIBE 401s.
  const { publication } = build(cam, { reportedUrl: async () => 'rtsp://stale:stale@10.0.0.5/live0' });

  assert.equal(await publication.url(), undefined, 'a URL that will not authenticate must not reach the player');
});

test('an address may carry a port, since a user pointing at one may not mean 554', () => {
  assert.deepEqual(splitAddress('10.0.0.5'), ['10.0.0.5', 554]);
  assert.deepEqual(splitAddress('10.0.0.5:8554'), ['10.0.0.5', 8554]);
  assert.deepEqual(splitAddress('10.0.0.5:'), ['10.0.0.5:', 554]);
  assert.deepEqual(splitAddress('10.0.0.5:nonsense'), ['10.0.0.5:nonsense', 554]);
});
