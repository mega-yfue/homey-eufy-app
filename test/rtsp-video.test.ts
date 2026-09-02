import { test } from 'vitest';
import assert from 'node:assert/strict';
import { RtspPublication, splitAddress, type RtspCapability } from '../lib/rtsp-video.js';

/** A camera whose publish switch the test can watch. */
function fakeCamera() {
  const calls = { publish: 0, withdraw: 0, auth: 0, scheme: undefined as string | undefined };
  let published = false;
  const rtsp: RtspCapability = {
    async publish() {
      calls.publish += 1;
      published = true;
    },
    async withdraw() {
      calls.withdraw += 1;
      published = false;
    },
    async requireAuth(_username, _password, scheme) {
      calls.auth += 1;
      calls.scheme = scheme;
    },
  };
  return { rtsp, calls, isPublished: () => published };
}

/** A clock the test moves by hand, so an idle window costs no wall time. */
function clock() {
  let t = 1_000;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

const credentials = { username: 'user', password: 'pass' };

function build(
  cam: ReturnType<typeof fakeCamera>,
  opts: {
    served?: (host: string, path: string) => number | undefined;
    lanIp?: () => Promise<string | undefined>;
    idleMs?: number;
    time?: ReturnType<typeof clock>;
  } = {},
) {
  const time = opts.time ?? clock();
  const publication = new RtspPublication({
    rtsp: cam.rtsp,
    credentials,
    lanIp: opts.lanIp ?? (async () => '10.0.0.5'),
    idleMs: opts.idleMs,
    now: time.now,
    wait: async () => {},
    probe: async (host: string, path: string) =>
      // Nothing is served until the camera is actually publishing — the real device answers 404 first.
      cam.isPublished() ? (opts.served ?? ((_h, p) => (p === '/live0' ? 200 : 404)))(host, path) : 404,
  });
  return { publication, time };
}

test('asking for the URL publishes the camera and stores credentials once', async () => {
  const cam = fakeCamera();
  const { publication } = build(cam);

  assert.equal(await publication.url(), 'rtsp://user:pass@10.0.0.5:554/live0');
  assert.equal(cam.calls.publish, 1);
  assert.equal(cam.calls.auth, 1);
  // Basic, not Digest: the player is given a URL and nothing else, and URL credentials are what an
  // RTSP client authenticates with using Basic.
  assert.equal(cam.calls.scheme, 'basic');

  // A second viewer reuses the verified endpoint rather than re-writing the switch.
  assert.equal(await publication.url(), 'rtsp://user:pass@10.0.0.5:554/live0');
  assert.equal(cam.calls.publish, 1);
  assert.equal(cam.calls.auth, 1);
});

test('two viewers opening at once publish the camera once', async () => {
  const cam = fakeCamera();
  const { publication } = build(cam);

  const urls = await Promise.all([publication.url(), publication.url(), publication.url()]);
  assert.deepEqual(new Set(urls), new Set(['rtsp://user:pass@10.0.0.5:554/live0']));
  assert.equal(cam.calls.publish, 1);
});

test('a camera nobody is watching is withdrawn', async () => {
  const cam = fakeCamera();
  const { publication, time } = build(cam, { idleMs: 3000 });

  await publication.url();
  assert.equal(publication.isPublished, true);

  time.advance(4000);
  await new Promise((r) => setTimeout(r, 1200)); // one sweep tick
  assert.equal(cam.calls.withdraw, 1);
  assert.equal(publication.isPublished, false);
  await publication.release();
});

test('a viewer who keeps watching keeps the camera published', async () => {
  const cam = fakeCamera();
  const { publication, time } = build(cam, { idleMs: 3000 });

  await publication.url();
  time.advance(2000);
  await publication.url();
  time.advance(2000);
  await new Promise((r) => setTimeout(r, 1200));

  assert.equal(cam.calls.withdraw, 0);
  assert.equal(publication.isPublished, true);
  await publication.release();
});

test('an address that stops answering is re-resolved, not served stale', async () => {
  const cam = fakeCamera();
  let host = '10.0.0.5';
  const publication = new RtspPublication({
    rtsp: cam.rtsp,
    credentials,
    lanIp: async () => host,
    now: () => 1000,
    wait: async () => {},
    probe: async (h, p) => (cam.isPublished() && h === host && p === '/live0' ? 200 : 404),
  });

  assert.equal(await publication.url(), 'rtsp://user:pass@10.0.0.5:554/live0');
  host = '10.0.0.9'; // the camera took a new lease
  assert.equal(await publication.url(), 'rtsp://user:pass@10.0.0.9:554/live0');
  await publication.release();
});

test('no LAN address means no URL, and the camera is not LEFT publishing for nothing', async () => {
  const cam = fakeCamera();
  const { publication } = build(cam, { lanIp: async () => undefined });

  assert.equal(await publication.url(), undefined);
  // One publish is spent on purpose: the publish command opens the station's P2P session on
  // demand, and the live session is the resolver's best address source — so the address is
  // retried on the far side of it. When that retry also misses, the camera must not be left
  // encoding: the publication withdraws on the spot.
  assert.equal(cam.calls.publish, 1);
  assert.equal(cam.calls.withdraw, 1);
  assert.equal(publication.isPublished, false);
});

test('a camera that publishes but serves no known path answers undefined', async () => {
  const cam = fakeCamera();
  const { publication } = build(cam, { served: () => 404 });

  assert.equal(await publication.url(), undefined);
  // It WAS published, so it has to be withdrawn by the caller — release is what does that.
  assert.equal(publication.isPublished, true);
  await publication.release();
  assert.equal(cam.calls.withdraw, 1);
});

test('release on a camera that never published writes nothing', async () => {
  const cam = fakeCamera();
  const { publication } = build(cam);
  await publication.release();
  assert.equal(cam.calls.withdraw, 0);
});

test('verifying publishes, reads the path, and puts the camera back down', async () => {
  const cam = fakeCamera();
  const { publication } = build(cam);

  assert.equal(await publication.verify(), '/live0');
  assert.equal(cam.calls.publish, 1);
  assert.equal(cam.calls.withdraw, 1, 'proving must not leave the camera publishing');
  assert.equal(publication.isPublished, false);
});

test('a camera whose RTSP server never answers verifies as no, and is left withdrawn', async () => {
  const cam = fakeCamera();
  const { publication } = build(cam, { served: () => 404 });

  assert.equal(await publication.verify(), undefined);
  assert.equal(cam.calls.withdraw, 1);
  assert.equal(publication.isPublished, false);
});

test('a camera with no LAN address verifies as no, withdrawn and not left encoding', async () => {
  const cam = fakeCamera();
  const { publication } = build(cam, { lanIp: async () => undefined });

  assert.equal(await publication.verify(), undefined);
  assert.equal(cam.calls.publish, 1);
  assert.equal(cam.calls.withdraw, 1);
  assert.equal(publication.isPublished, false);
});

test('an address may carry a port, since a user pointing at one may not mean 554', () => {
  assert.deepEqual(splitAddress('10.0.0.5'), ['10.0.0.5', 554]);
  assert.deepEqual(splitAddress('10.0.0.5:8554'), ['10.0.0.5', 8554]);
  // Not a port: keep the whole thing as the host rather than truncating it into something wrong.
  assert.deepEqual(splitAddress('10.0.0.5:'), ['10.0.0.5:', 554]);
  assert.deepEqual(splitAddress('10.0.0.5:nonsense'), ['10.0.0.5:nonsense', 554]);
  assert.deepEqual(splitAddress('10.0.0.5:99999'), ['10.0.0.5:99999', 554]);
});

test('a path the user supplied is the only one tried, and is still checked first', async () => {
  const cam = fakeCamera();
  const asked: string[] = [];
  const publication = new RtspPublication({
    rtsp: cam.rtsp,
    credentials,
    lanIp: async () => '10.0.0.5:8554',
    path: () => '/its/own/path',
    now: () => 1000,
    wait: async () => {},
    probe: async (_host, path, opts) => {
      asked.push(`${path}@${opts?.port}`);
      return cam.isPublished() && path === '/its/own/path' ? 200 : 404;
    },
  });

  assert.equal(await publication.url(), 'rtsp://user:pass@10.0.0.5:8554/its/own/path');
  // The built-in guesses are not tried alongside it — they would only report the wrong reason.
  // (The second probe of the same path is the credential verification after discovery.)
  assert.ok(asked.every((a) => a === '/its/own/path@8554'), `only the supplied path is probed (${asked})`);
  await publication.release();
});

test('a device-reported path is tried first, with the built-in guesses still behind it', async () => {
  const cam = fakeCamera();
  const asked: string[] = [];
  const publication = new RtspPublication({
    rtsp: cam.rtsp,
    credentials,
    lanIp: async () => '10.0.0.5',
    // The record volunteered a path the candidate list does not know — but records go stale, so
    // when the hint is not served, discovery must fall through to a guess that is.
    pathHint: async () => '/device/said/here',
    now: () => 1000,
    wait: async () => {},
    probe: async (_host, path) => {
      asked.push(path);
      return cam.isPublished() && path === '/live0' ? 200 : 404;
    },
  });

  assert.equal(await publication.url(), 'rtsp://user:pass@10.0.0.5:554/live0');
  assert.equal(asked[0], '/device/said/here', 'the reported path is the first candidate');
  assert.ok(asked.includes('/live0'), 'the built-in guesses stay behind the hint');
  await publication.release();
});

test('a supplied path that is not served fails as a wrong path, not as a broken stream', async () => {
  const cam = fakeCamera();
  const publication = new RtspPublication({
    rtsp: cam.rtsp,
    credentials,
    lanIp: async () => '10.0.0.5',
    path: () => '/typo',
    now: () => 1000,
    wait: async () => {},
    probe: async () => 404,
  });

  assert.equal(await publication.verify(), undefined);
  assert.equal(cam.calls.withdraw, 1);
});

test('a switch the device reports already ON is adopted: no re-write, and never withdrawn', async () => {
  const cam = fakeCamera();
  // The vendor app (or a NAS setup) turned the switch on before this app ever looked: device truth
  // says published, so this publication must not write the switch — and, on idle or release, must
  // not turn off a stream someone else's recorder may be reading.
  const time = clock();
  const publication = new RtspPublication({
    rtsp: cam.rtsp,
    credentials,
    lanIp: async () => '10.0.0.5',
    isPublished: () => true,
    now: time.now,
    wait: async () => {},
    probe: async (_h, p) => (p === '/live0' ? 200 : 404),
  });

  assert.equal(await publication.url(), 'rtsp://user:pass@10.0.0.5:554/live0');
  assert.equal(cam.calls.publish, 0, 'the switch is not re-written');
  await publication.release();
  assert.equal(cam.calls.withdraw, 0, 'someone else turned it on; it is not ours to turn off');
});

test('a switch the device reports OFF is published normally and withdrawn as usual', async () => {
  const cam = fakeCamera();
  const time = clock();
  const publication = new RtspPublication({
    rtsp: cam.rtsp,
    credentials,
    lanIp: async () => '10.0.0.5',
    isPublished: () => false,
    now: time.now,
    wait: async () => {},
    probe: async (_h, p) => (cam.isPublished() && p === '/live0' ? 200 : 404),
  });

  assert.equal(await publication.url(), 'rtsp://user:pass@10.0.0.5:554/live0');
  assert.equal(cam.calls.publish, 1);
  await publication.release();
  assert.equal(cam.calls.withdraw, 1);
});

test('an adopted switch that serves nothing is distrusted: re-written once and probed again', async () => {
  const cam = fakeCamera();
  // The hardware case: the device REPORTS rtspStream on, but nothing answers a DESCRIBE — a stale
  // param (a station that rebooted keeps the setting and drops the server). The claim must not be
  // the last word: the switch is written for real, and the probe runs again.
  const time = clock();
  const publication = new RtspPublication({
    rtsp: cam.rtsp,
    credentials,
    lanIp: async () => '10.0.0.5',
    isPublished: () => true,
    now: time.now,
    wait: async () => {},
    // Nothing serves until OUR write actually lands — the reported state was a lie.
    probe: async (_h, p) => (cam.isPublished() && p === '/live0' ? 200 : 404),
  });

  assert.equal(await publication.url(), 'rtsp://user:pass@10.0.0.5:554/live0');
  assert.equal(cam.calls.publish, 1, 'the stale claim was overridden with a real write');
  await publication.release();
  assert.equal(cam.calls.withdraw, 1, 'having written the switch, it is ours to turn off');
});

test('a running vendor publication is adopted wholesale: its reported URL, zero writes', async () => {
  const cam = fakeCamera();
  // The user enabled RTSP in the vendor app; the record carries the link that app displays, with
  // the DEVICE's credentials embedded. Adopting must play exactly that and write NOTHING — the
  // credential write is a write too, and writing this app's pair over the vendor's is what cycled
  // the server out from under the link on hardware.
  const reported = 'rtsp://deviceuser:devicepass@10.0.0.5/live0';
  const probed: string[] = [];
  const publication = new RtspPublication({
    rtsp: cam.rtsp,
    credentials,
    lanIp: async () => '10.0.0.5',
    isPublished: () => true,
    reportedUrl: async () => reported,
    now: () => 1000,
    wait: async () => {},
    probe: async (h, p) => {
      probed.push(`${h}${p}`);
      return h === '10.0.0.5' && p === '/live0' ? 200 : 404;
    },
  });

  assert.equal(await publication.url(), reported, 'the device-reported URL is served verbatim');
  assert.equal(cam.calls.publish, 0);
  assert.equal(cam.calls.auth, 0, 'no credential write over the vendor pair');
  // A second viewer re-verifies and reuses the adopted URL.
  assert.equal(await publication.url(), reported);
  await publication.release();
  assert.equal(cam.calls.withdraw, 0, 'the vendor publication is not this app\'s to withdraw');
});

test('a reported URL that is not serving falls back to publishing under this app', async () => {
  const cam = fakeCamera();
  const publication = new RtspPublication({
    rtsp: cam.rtsp,
    credentials,
    lanIp: async () => '10.0.0.5',
    isPublished: () => true,
    // The record still carries a link, but nothing answers it — a stale record or a dead server.
    reportedUrl: async () => 'rtsp://deviceuser:devicepass@10.0.0.9/live0',
    now: () => 1000,
    wait: async () => {},
    // Only THIS app's own publish brings the server up, on the resolved address.
    probe: async (h, p) => (cam.isPublished() && h === '10.0.0.5' && p === '/live0' ? 200 : 404),
  });

  assert.equal(await publication.url(), 'rtsp://user:pass@10.0.0.5:554/live0');
  assert.equal(cam.calls.publish, 1, 'the owned flow published for real');
  assert.equal(cam.calls.auth, 1, 'the owned flow wrote its credentials');
  await publication.release();
  assert.equal(cam.calls.withdraw, 1, 'an owned publication is withdrawn as usual');
});

test('a reported URL whose embedded credentials are stale is NOT adopted', async () => {
  const cam = fakeCamera();
  // The hardware case that forced this: the record (cloud AND realtime) still carries a previous
  // cycle's pair — the vendor app regenerates the credentials on every publish toggle and the
  // device reports the new pair nowhere this app can read. The stream answers a DESCRIBE, so a
  // serve-only check adopts a link the player cannot authenticate; only a 200 WITH the embedded
  // credentials may adopt.
  const publication = new RtspPublication({
    rtsp: cam.rtsp,
    credentials,
    lanIp: async () => '10.0.0.5',
    isPublished: () => true,
    reportedUrl: async () => 'rtsp://staleuser:stalepass@10.0.0.5/live0',
    now: () => 1000,
    wait: async () => {},
    probe: async (_h, p, opts) => {
      if (p !== '/live0') return 404;
      // Served and protected: only the app's own pair authenticates; the stale pair gets 401.
      if (!opts?.credentials) return 401;
      return opts.credentials.username === 'user' && opts.credentials.password === 'pass' ? 200 : 401;
    },
  });

  assert.equal(await publication.url(), 'rtsp://user:pass@10.0.0.5:554/live0', 'the owned flow takes over');
  assert.equal(cam.calls.auth, 1, 'the owned flow wrote its own credentials');
  assert.equal(cam.calls.publish, 1);
  await publication.release();
  assert.equal(cam.calls.withdraw, 1);
});
