import { test } from 'vitest';
import assert from 'node:assert/strict';
import { CommandResultError } from '@mega-yfue/eufy-sdk';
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

/**
 * A clock holding every pending timer, so a test can run a whole retry schedule without the wall time.
 *
 * Unlike {@link fakeClock} this keeps more than one: the operation bounds register and clear their own
 * as each SDK command settles, and a withdraw retry outlives all of them.
 */
function scheduler(): TimeoutClock & { pending: () => number; fire: () => Promise<void> } {
  const timers = new Map<number, () => void>();
  let next = 1;
  return {
    setTimeout: (fn) => {
      const id = next++;
      timers.set(id, fn);
      return id;
    },
    clearTimeout: (handle) => {
      timers.delete(handle as number);
    },
    pending: () => timers.size,
    fire: async () => {
      const due = [...timers.values()];
      timers.clear();
      for (const fn of due) fn();
      // The timer starts an async withdraw; let it run to completion before the test looks.
      for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
    },
  };
}

/** A promise that never settles — an SDK command to a camera that never finishes connecting. */
function hang<T>(): Promise<T> {
  return new Promise<T>(() => {});
}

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
    clock?: TimeoutClock;
    isPowered?: () => boolean | undefined;
    onOwnership?: (owned: boolean) => void;
    isWatched?: () => boolean | undefined;
    isReachable?: () => boolean | undefined;
    describeDevice?: () => string;
    onNotServed?: () => void;
    log?: (...args: unknown[]) => void;
  } = {},
) {
  const time = opts.time ?? clock();
  const publication = new RtspPublication({
    rtsp: cam.rtsp,
    reportedUrl: opts.reportedUrl ?? (async () => DEVICE_URL),
    isPublished: () => cam.isPublished(),
    ...(opts.isPowered ? { isPowered: opts.isPowered } : {}),
    ...(opts.onOwnership ? { onOwnership: opts.onOwnership } : {}),
    ...(opts.isWatched ? { isWatched: opts.isWatched } : {}),
    ...(opts.isReachable ? { isReachable: opts.isReachable } : {}),
    describeDevice: opts.describeDevice,
    onNotServed: opts.onNotServed,
    log: opts.log,
    idleMs: opts.idleMs,
    now: time.now,
    wait: async () => {},
    ...(opts.clock ? { clock: opts.clock } : {}),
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

  assert.equal(await publication.url(), undefined, 'nothing to serve → no live video');
  // We enabled it to try; with no URL to build, we withdraw what we turned on.
  assert.equal(cam.calls.publish, 1);
  assert.equal(cam.calls.withdraw, 1);
  assert.equal(publication.isPublished, false);
});

/** Let all pending microtasks drain, so a suspended resolve() has reached its next op bound. */
const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

test('a publish that never returns is timed out, and the camera we turned on is withdrawn', async () => {
  // The overnight battery-drain bug: the device turns RTSP on, but the P2P publish command never
  // resolves. The old code set `published`/`ownsSwitch` only after that await, so nothing ever
  // withdrew — the camera encoded all night. Now the switch is claimed up front and the op is bounded.
  const calls = { publish: 0, withdraw: 0 };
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
  };
  const ck = fakeClock();
  const publication = new RtspPublication({
    rtsp,
    reportedUrl: async () => undefined, // …and nothing says where it serves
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

test('a publish whose answer never arrives is kept when the camera turns out to be serving', async () => {
  // A station whose replies go missing still acts on the command: ending the view there froze a
  // stream the station was serving. The DESCRIBE on the reported URL is the proof either way.
  const calls = { publish: 0, withdraw: 0 };
  let published = false;
  const rtsp: RtspCapability = {
    publish() {
      calls.publish += 1;
      published = true;
      return hang();
    },
    async withdraw() {
      calls.withdraw += 1;
      published = false;
    },
  };
  const ck = fakeClock();
  const publication = new RtspPublication({
    rtsp,
    reportedUrl: async () => DEVICE_URL,
    isPublished: () => published,
    now: () => 1000,
    wait: async () => {},
    clock: ck,
    probe: async () => 200,
  });

  const urlPromise = publication.url();
  await flush();
  ck.fire(); // the publish bound elapses
  assert.equal(await urlPromise, DEVICE_URL);
  assert.equal(calls.publish, 1);
  assert.equal(calls.withdraw, 0);
  assert.equal(publication.isPublished, true, 'still owned, so the idle window withdraws it');
  await publication.release();
  assert.equal(calls.withdraw, 1);
});

test('a URL the camera reports is served without waiting for the answer to the publish', async () => {
  const cam = fakeCamera(false);
  const publish = cam.rtsp.publish.bind(cam.rtsp);
  cam.rtsp.publish = () => {
    void publish();
    return hang();
  };
  const { publication } = build(cam, { clock: fakeClock() }); // the publish bound never fires

  assert.equal(await publication.url(), DEVICE_URL);
  await publication.release();
  assert.equal(cam.calls.withdraw, 1, 'the switch is still ours to turn off');
});

test('a device-URL read that never returns is timed out, and the camera is withdrawn', async () => {
  // The other hang point: the switch goes on, but the live P2P URL read never comes back. Same rule —
  // the read is bounded, and a camera we enabled to try is turned off again rather than left encoding.
  const cam = fakeCamera(false);
  const ck = fakeClock();
  const { publication } = build(cam, { reportedUrl: () => hang(), clock: ck });

  const urlPromise = publication.url();
  await flush();
  ck.fire(); // the URL-read bound elapses
  assert.equal(await urlPromise, undefined);
  assert.equal(cam.calls.publish, 1, 'we enabled it to try');
  assert.equal(cam.calls.withdraw, 1, 'a read that hangs still leaves the camera off');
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

test('a camera already publishing is asked for its URL ONCE, not once per readiness poll', async () => {
  // The read is a P2P command and its crypto is where this app's resident memory comes from. It used to
  // sit inside the readiness loop, so a camera that reported nothing cost twenty of them per resolve,
  // per camera, every idle cycle — measured as a steady stream on the Homey Pro 2026 that died on the
  // memory limit. A camera that was already publishing has already told the station, or never will.
  const cam = fakeCamera(true);
  let reads = 0;
  const { publication } = build(cam, {
    reportedUrl: async () => {
      reads += 1;
      return undefined;
    },
  });

  assert.equal(await publication.url(), undefined, 'nothing to serve');
  assert.equal(reads, 1, `read the device URL ${reads} times; once is the answer`);
  assert.equal(cam.calls.publish, 0, 'a camera already publishing is not re-published');
});

test('a camera this app just published is asked a few times, because it may not have told the station yet', async () => {
  const cam = fakeCamera(false);
  let reads = 0;
  const { publication } = build(cam, {
    reportedUrl: async () => {
      reads += 1;
      return reads < 3 ? undefined : DEVICE_URL;
    },
  });

  assert.equal(await publication.url(), DEVICE_URL, 'the URL that arrived on the third read');
  assert.equal(reads, 3);
});

test('the readiness wait happens on the LAN probe, not by re-reading over P2P', async () => {
  // A freshly published camera answers 404 until its server is up. Absorbing that by asking the station
  // for the URL again is what made the wait expensive; the DESCRIBE is one LAN round-trip.
  const cam = fakeCamera(false);
  let reads = 0;
  let probes = 0;
  const { publication } = build(cam, {
    reportedUrl: async () => {
      reads += 1;
      return DEVICE_URL;
    },
    served: () => {
      probes += 1;
      return probes < 5 ? 404 : 200;
    },
  });

  assert.equal(await publication.url(), DEVICE_URL);
  assert.equal(reads, 1, 'one read, however long the server takes to come up');
  assert.equal(probes, 5, 'the wait was spent on the cheap probe');
});

test('a reported URL that never serves is read once more, and the current one is served', async () => {
  // The credentials regenerate on every publish, so the first read can carry the previous pair: a
  // doorbell answered no DESCRIBE with a 200 for 20 s, then reported itself still publishing.
  const cam = fakeCamera(false);
  const reported = ['rtsp://old:old@10.0.0.5/live0', DEVICE_URL];
  const { publication } = build(cam, { reportedUrl: async () => reported.shift() });

  assert.equal(await publication.url(), DEVICE_URL);
  assert.equal(cam.calls.withdraw, 0);
});

test('a camera whose reported URLs never serve is read twice, then withdrawn', async () => {
  const cam = fakeCamera(false);
  let reads = 0;
  const lines: string[] = [];
  const { publication } = build(cam, {
    reportedUrl: async () => {
      reads += 1;
      return DEVICE_URL;
    },
    describeDevice: () => 'T8000, standalone',
    log: (...args) => lines.push(args.join(' ')),
    served: () => 401,
  });

  assert.equal(await publication.url(), undefined);
  assert.equal(reads, 2);
  assert.equal(cam.calls.withdraw, 1);
  const line = lines.find((l) => l.includes('never served'));
  assert.ok(line?.includes('(T8000, standalone, path /live0, last answer: 401)'), line);
  const { username, password, hostname } = new URL(DEVICE_URL);
  for (const secret of [username, password, hostname]) assert.ok(!line.includes(secret), 'no credentials or address');
});

test('a reported URL that only answers 404 is waited on once', async () => {
  // A HomeBase 2 reported a URL for a doorbell and answered 404 on it; a second wait asked the same again.
  const cam = fakeCamera(false);
  let reads = 0;
  let notServed = 0;
  const { publication } = build(cam, {
    reportedUrl: async () => {
      reads += 1;
      return DEVICE_URL;
    },
    onNotServed: () => (notServed += 1),
    served: () => 404,
  });

  assert.equal(await publication.url(), undefined);
  assert.equal(reads, 1);
  assert.equal(notServed, 1);
  assert.equal(cam.calls.withdraw, 1);
});

test('a camera with no URL is not re-published on every ask — it is answered from memory', async () => {
  // Homey asks for a URL far more often than a camera changes its mind about having one. Every ask that
  // got through ran a publish plus a P2P read, which is the cadence the crash log showed.
  const cam = fakeCamera(false);
  let reads = 0;
  const { publication, time } = build(cam, {
    reportedUrl: async () => {
      reads += 1;
      return undefined;
    },
  });

  assert.equal(await publication.url(), undefined);
  const readsAfterFirst = reads;
  const publishesAfterFirst = cam.calls.publish;

  for (let i = 0; i < 5; i++) assert.equal(await publication.url(), undefined);
  assert.equal(reads, readsAfterFirst, 'no further P2P reads inside the backoff');
  assert.equal(cam.calls.publish, publishesAfterFirst, 'and no further publishes');

  // Once the backoff is past, the camera is given another chance — it may have come back.
  time.advance(5 * 60_000 + 1);
  assert.equal(await publication.url(), undefined);
  assert.ok(reads > readsAfterFirst, 'the camera is asked again once the backoff has passed');
});

test('a camera that never reports a URL is asked less and less often', async () => {
  // A flat five-minute backoff is right for a camera that is briefly out of touch and wrong for the
  // one whose station never reports a URL at all: that one answers "no URL" every time and was asked
  // again twelve times an hour, forever — 288 P2P wakes a day, each a publish, up to three reads and
  // a withdraw. On a battery camera that is the drain on its own. Reported from the field by a tester
  // whose eufyCam went flat in a day while three of their stations reported no URL at all.
  const cam = fakeCamera(false);
  const time = clock();
  const { publication } = build(cam, { reportedUrl: async () => undefined, time });

  assert.equal(await publication.url(), undefined);
  assert.equal(cam.calls.publish, 1);

  // The FIRST refusal costs half a minute, so the viewer of a camera that was merely late gets it on
  // the next try.
  time.advance(30_000 - 1);
  assert.equal(await publication.url(), undefined);
  assert.equal(cam.calls.publish, 1, 'the camera was woken inside its backoff');
  time.advance(2);
  assert.equal(await publication.url(), undefined);
  assert.equal(cam.calls.publish, 2);

  // The second costs five minutes, and the third ten.
  for (const [minutes, publishes] of [[5, 3], [10, 4]] as const) {
    time.advance(minutes * 60_000 - 1);
    assert.equal(await publication.url(), undefined);
    assert.equal(cam.calls.publish, publishes - 1, `the camera was woken inside its ${minutes} min backoff`);
    time.advance(2);
    assert.equal(await publication.url(), undefined);
    assert.equal(cam.calls.publish, publishes);
  }

  // And it settles at an hour instead of climbing away forever.
  for (let i = 0; i < 10; i++) {
    time.advance(60 * 60_000);
    await publication.url();
  }
  const woken = cam.calls.publish;
  time.advance(60 * 60_000 + 1);
  assert.equal(await publication.url(), undefined);
  assert.equal(cam.calls.publish, woken + 1, 'the backoff climbed past its ceiling');
});

test('a camera that starts reporting a URL clears the backoff', async () => {
  const cam = fakeCamera(false);
  let reported: string | undefined;
  const { publication, time } = build(cam, { reportedUrl: async () => reported });

  assert.equal(await publication.url(), undefined);
  reported = DEVICE_URL;
  time.advance(5 * 60_000 + 1);
  assert.equal(await publication.url(), DEVICE_URL);
  // And the next ask is served from the adopted URL rather than waiting out a stale backoff.
  assert.equal(await publication.url(), DEVICE_URL);
});

test('a withdrawal is reported against the device, not against the command', async () => {
  // A station serves ONE camera at a time, so a publication that outlives its withdrawal holds that
  // slot against every other stream on the station — including the local pull the app falls back to.
  // "withdraw resolved" is not "the switch is off", and only the second one is worth logging as done.
  const cam = fakeCamera(false);
  const lines: string[] = [];
  let reported = false;
  const publication = new RtspPublication({
    rtsp: {
      publish: async () => {
        reported = true;
      },
      // Accepted by the device, and ignored by it: the switch stays on.
      withdraw: async () => {},
    },
    reportedUrl: async () => DEVICE_URL,
    isPublished: () => reported,
    now: () => 1_000,
    wait: async () => {},
    probe: async () => 200,
    log: (...args) => lines.push(args.join(' ')),
  });

  await publication.url();
  await publication.release();

  assert.ok(
    lines.some((l) => l.includes('still publishing')),
    lines.join('\n'),
  );
  assert.ok(!lines.some((l) => l.includes('[rtsp] withdrawn')), 'a withdrawal that did not take was called done');
  assert.equal(cam.calls.withdraw, 0);
});

test('a withdrawal that did not take leaves the publication OURS, and is sent again', async () => {
  // The battery drain a tester reported, in full. Ownership used to be dropped before the withdraw
  // was even sent, so a camera that kept reporting itself published was read as somebody else's on
  // the very next attach — and a foreign publication is never withdrawn, by design (a NAS recording
  // is not this app's to end). The switch then stayed on for good: the camera encodes continuously
  // with nothing in the process willing to stop it, which on a battery model is a flat cell in a day.
  //
  // The log line has always promised the opposite ("it stays owned here, so the next attach withdraws
  // it again"); this is the code agreeing with it.
  const calls = { publish: 0, withdraw: 0 };
  const owned: boolean[] = [];
  let published = false;
  const cam = {
    rtsp: {
      publish: async () => {
        calls.publish += 1;
        published = true;
      },
      // Accepted by the device and ignored by it — until the third one, which finally lands.
      withdraw: async () => {
        calls.withdraw += 1;
        if (calls.withdraw >= 3) published = false;
      },
    } satisfies RtspCapability,
    calls,
    isPublished: () => published,
  };
  const { publication } = build(cam, { onOwnership: (v) => owned.push(v) });

  assert.equal(await publication.url(), DEVICE_URL);
  await publication.release();
  assert.equal(calls.withdraw, 1);
  assert.equal(publication.isForeign, false, 'the app read its own stuck publication as somebody else\'s');
  assert.deepEqual(owned, [true], 'ownership was let go of before the switch was confirmed off');

  // The next viewer finds the publication still live and still ours: nothing is re-published...
  assert.equal(await publication.url(), DEVICE_URL);
  assert.equal(calls.publish, 1, 'a camera that never stopped publishing was published again');

  // ...and every idle window after that sends the withdraw again, until the device says it is off.
  await publication.release();
  assert.equal(calls.withdraw, 2);
  await publication.url();
  await publication.release();
  assert.equal(calls.withdraw, 3);
  assert.equal(published, false, 'the stuck publication was never turned off');
  assert.deepEqual(owned, [true, false], 'the confirmed withdrawal did not release ownership');
});

test('a publication the app found already on is marked foreign and never withdrawn', async () => {
  const cam = fakeCamera(true);
  const { publication } = build(cam);
  assert.equal(await publication.url(), DEVICE_URL);
  assert.equal(publication.isForeign, true, 'a switch that was already on is not the app\'s');
  await publication.release();
  assert.equal(cam.calls.withdraw, 0, 'a foreign publication is not this app\'s to end');
  assert.equal(cam.isPublished(), true);
});

test('a publication left on by a restart is reclaimed, not read as somebody else\'s', async () => {
  // The switch is a persistent device setting and the app is killed routinely. Whatever it turned on
  // just before that stays on — and the device then reports itself published, so the next run reads
  // its own leftover publication as a NAS's and refuses to touch it. On a battery model that is the
  // drain that ends the day. Ownership has to be told to the caller so it can outlive the process.
  const cam = fakeCamera(false);
  const owned: boolean[] = [];
  const { publication } = build(cam);
  assert.equal(await publication.url(), DEVICE_URL);
  assert.equal(cam.isPublished(), true);

  // A second life: the switch is on, and nothing in memory remembers it was ours.
  const reborn = new RtspPublication({
    rtsp: cam.rtsp,
    reportedUrl: async () => DEVICE_URL,
    isPublished: () => cam.isPublished(),
    now: () => 1_000,
    wait: async () => {},
    probe: async () => 200,
    onOwnership: (v) => owned.push(v),
  });
  await reborn.reclaim();

  assert.equal(cam.isPublished(), false, 'the leftover publication was left on');
  assert.equal(cam.calls.withdraw, 1);
  assert.deepEqual(owned, [false], 'ownership was not released after the withdraw');
});

test('a stale reading is not evidence that somebody else published', async () => {
  // `isPublished` answers undefined when the caller has nothing fresh — the SDK's property cache stops
  // moving when realtime is down. Undefined must mean "publish it and own it", never "leave it alone",
  // or a switch this app set is adopted by nobody and stays on.
  const cam = fakeCamera(true); // the device says published, but the caller cannot vouch for it
  const owned: boolean[] = [];
  const publication = new RtspPublication({
    rtsp: cam.rtsp,
    reportedUrl: async () => DEVICE_URL,
    isPublished: () => undefined,
    now: () => 1_000,
    wait: async () => {},
    probe: async () => 200,
    onOwnership: (v) => owned.push(v),
  });

  assert.equal(await publication.url(), DEVICE_URL);
  assert.equal(publication.isForeign, false, 'an unreadable switch was treated as somebody else\'s');
  assert.deepEqual(owned, [true], 'the app did not take ownership of a switch it wrote');
  await publication.release();
  assert.equal(cam.calls.withdraw, 1, 'a switch this app set was left on');
});

test('a camera that is switched off is never published', async () => {
  const cam = fakeCamera(false);
  let reads = 0;
  const { publication } = build(cam, {
    isPowered: () => false,
    reportedUrl: async () => {
      reads += 1;
      return DEVICE_URL;
    },
  });

  assert.equal(await publication.url(), undefined, 'no URL for a camera with nothing to show');
  // The two things that must NOT have happened. The publish write is the one that starts an encoder;
  // the URL read is a P2P command, which on a battery camera is a wake — and waking a camera the
  // person switched off to ask what it is serving is the whole of the bug this guards.
  assert.equal(cam.calls.publish, 0, 'an off camera is not published');
  assert.equal(reads, 0, 'an off camera is not read over P2P either');
});

test('being asked while off does not hold a later publication open', async () => {
  // `url()` moves `lastRequestAt`, which is what the idle sweeper measures. If a refusal counted as
  // interest, a tile opened while the camera was off would keep the NEXT publication alive past its
  // idle window — so the refusal has to happen before that clock is touched.
  const cam = fakeCamera(false);
  let powered = false;
  const { publication, time } = build(cam, { isPowered: () => powered, idleMs: 3000 });

  assert.equal(await publication.url(), undefined);

  powered = true;
  assert.equal(await publication.url(), DEVICE_URL, 'switched on again, it serves as usual');
  assert.equal(cam.calls.publish, 1);

  time.advance(4000);
  await new Promise((r) => setTimeout(r, 1200));
  assert.equal(cam.calls.withdraw, 1, 'the publication still closes on its own idle window');
});

test('a device with no power switch is served as before', async () => {
  // `isPowered` answers `undefined` for a camera that has no on/off at all. Only an explicit `false`
  // refuses; anything else must leave the path exactly as it was.
  const cam = fakeCamera(false);
  const { publication } = build(cam, { isPowered: () => undefined });

  assert.equal(await publication.url(), DEVICE_URL);
  assert.equal(cam.calls.publish, 1);
});

test('a reading taken before the withdraw is not evidence that the switch stuck', async () => {
  // Reported from the field the day a HomeBase 3 firmware update turned RTSP on: every camera the app
  // published logged "the device still reports its publication ON" the moment its tile closed, and the
  // publication stayed owned-but-unconfirmed for good.
  //
  // Nothing was stuck. The station ANNOUNCES the publish switch when it starts the stream and then
  // nothing moves that reading, so the value in the SDK's cache at withdraw time is the one pushed when
  // the stream came up a minute earlier — the publication's own birth announcement, re-read after it
  // was killed and called proof it refused to die.
  const time = clock();
  const lines: string[] = [];
  const owned: boolean[] = [];
  const calls = { publish: 0, withdraw: 0 };
  let serving = false;
  // The cached reading and WHEN it was taken: set by the station's push, and untouched after that.
  let reported: boolean | undefined = false;
  let reportedAt = time.now();
  const publication = new RtspPublication({
    rtsp: {
      publish: async () => {
        calls.publish += 1;
        serving = true;
        reported = true;
        reportedAt = time.now();
      },
      // The withdraw lands: the stream stops. The device just never says so again.
      withdraw: async () => {
        calls.withdraw += 1;
        serving = false;
      },
    },
    reportedUrl: async () => DEVICE_URL,
    isPublished: () => reported,
    publishedReadingAt: () => reportedAt,
    onOwnership: (v) => owned.push(v),
    now: time.now,
    wait: async () => {},
    probe: async () => (serving ? 200 : 404),
    log: (...args) => lines.push(args.join(' ')),
  });

  assert.equal(await publication.url(), DEVICE_URL);
  assert.equal(publication.isForeign, false);

  // A minute of watching, then the tile closes and the idle window withdraws it.
  time.advance(60_000);
  await publication.release();

  assert.equal(calls.withdraw, 1);
  assert.equal(publication.isPublished, false, 'a camera that stopped serving was still held published');
  assert.deepEqual(owned, [true, false], 'the withdrawal was never confirmed, so the switch stayed owned');
  assert.ok(
    lines.some((l) => l.includes('[rtsp] withdrawn')),
    lines.join('\n'),
  );
  assert.ok(
    !lines.some((l) => l.includes('still publishing')),
    'a publication that stopped serving was reported as stuck',
  );
});

test('a stream that is still answering is still published, whatever the cache says', async () => {
  // The other half of the same judgement: the DESCRIBE is the present tense. A camera that keeps
  // serving after its withdraw is genuinely stuck, and must stay owned — dropping it there is what
  // made the app read its own leftover publication as a NAS's and leave it on for ever.
  const time = clock();
  const lines: string[] = [];
  const owned: boolean[] = [];
  const publication = new RtspPublication({
    rtsp: {
      publish: async () => {},
      // Accepted by the device and ignored by it.
      withdraw: async () => {},
    },
    reportedUrl: async () => DEVICE_URL,
    // The device says OFF — and it is still serving, so the reading is the thing that is wrong.
    isPublished: () => false,
    publishedReadingAt: () => time.now(),
    onOwnership: (v) => owned.push(v),
    now: time.now,
    wait: async () => {},
    probe: async () => 200,
    log: (...args) => lines.push(args.join(' ')),
  });

  assert.equal(await publication.url(), DEVICE_URL);
  time.advance(60_000);
  await publication.release();

  assert.deepEqual(owned, [true], 'a publication still serving was let go of');
  assert.ok(
    lines.some((l) => l.includes('still publishing')),
    lines.join('\n'),
  );
});

test('a withdrawal that did not take is sent again on a timer, not at the next viewer', async () => {
  // "The next attach withdraws it again" is a promise the app cannot keep on its own: the publication
  // went idle BECAUSE the last viewer closed the tile, so the traffic the retry was riding on is the
  // traffic that stopped. Nobody opens this camera again — and the retries are what turn it off.
  const calls = { publish: 0, withdraw: 0 };
  let published = false;
  const cam = {
    rtsp: {
      publish: async () => {
        calls.publish += 1;
        published = true;
      },
      // Ignored by the device until the third one, which finally lands.
      withdraw: async () => {
        calls.withdraw += 1;
        if (calls.withdraw >= 3) published = false;
      },
    } satisfies RtspCapability,
    calls,
    isPublished: () => published,
  };
  const timers = scheduler();
  const owned: boolean[] = [];
  const { publication, time } = build(cam, { clock: timers, idleMs: 3_000, onOwnership: (v) => owned.push(v) });

  assert.equal(await publication.url(), DEVICE_URL);
  time.advance(4_000);
  await publication.release();
  assert.equal(calls.withdraw, 1, 'the first withdraw was not sent');
  assert.equal(timers.pending(), 1, 'a stuck publication was left with nothing to turn it off');

  await timers.fire();
  assert.equal(calls.withdraw, 2, 'the retry did not send the withdraw again');
  await timers.fire();
  assert.equal(calls.withdraw, 3);

  assert.equal(published, false, 'the stuck publication was never turned off');
  assert.equal(timers.pending(), 0, 'a confirmed withdrawal left a retry armed');
  assert.deepEqual(owned, [true, false], 'the confirmed withdrawal did not release ownership');
});

test('the retries are a handful, then the publication is left owned rather than poked forever', async () => {
  // A P2P command to a battery camera every twenty seconds is the disease, not the cure. A switch that
  // is still on after every retry stays OWNED — the next attach withdraws it, and so does a restart —
  // but nothing keeps waking the camera to ask.
  const calls = { publish: 0, withdraw: 0 };
  let published = false;
  const cam = {
    rtsp: {
      publish: async () => {
        calls.publish += 1;
        published = true;
      },
      // Accepted by the device and ignored by it, for good.
      withdraw: async () => {
        calls.withdraw += 1;
      },
    } satisfies RtspCapability,
    calls,
    isPublished: () => published,
  };
  const timers = scheduler();
  const { publication, time } = build(cam, { clock: timers, idleMs: 3_000 });

  assert.equal(await publication.url(), DEVICE_URL);
  time.advance(4_000);
  await publication.release();
  for (let i = 0; i < 6; i++) await timers.fire();

  assert.equal(calls.withdraw, 4, 'the withdraw was re-sent without end');
  assert.equal(timers.pending(), 0, 'a camera nothing can turn off was left on a timer forever');
});

test('a viewer coming back cancels the retry rather than being cut off mid-stream', async () => {
  const calls = { publish: 0, withdraw: 0 };
  let published = false;
  const cam = {
    rtsp: {
      publish: async () => {
        calls.publish += 1;
        published = true;
      },
      // Accepted by the device and ignored by it, for good.
      withdraw: async () => {
        calls.withdraw += 1;
      },
    } satisfies RtspCapability,
    calls,
    isPublished: () => published,
  };
  const timers = scheduler();
  const { publication, time } = build(cam, { clock: timers, idleMs: 3_000 });

  assert.equal(await publication.url(), DEVICE_URL);
  time.advance(4_000);
  await publication.release();
  assert.equal(calls.withdraw, 1);
  assert.equal(timers.pending(), 1);

  // Somebody opens the camera again while the retry is waiting.
  assert.equal(await publication.url(), DEVICE_URL);
  assert.equal(timers.pending(), 0, 'a pending withdraw would have fired into the middle of a stream');
  assert.equal(calls.publish, 1, 'a publication that never stopped was published again');
});

test('a reading that predates the app\'s own withdraw is not somebody else\'s publication', async () => {
  // The same stale announcement, one attach later. The device goes on reporting the publication it
  // announced when the stream started, so a camera this app published, withdrew, and came back to
  // would be read as a NAS's — and a foreign publication is never published, never withdrawn, and
  // never serves anything here. Only a reading taken since this app's own withdraw can say that.
  const time = clock();
  const calls = { publish: 0, withdraw: 0 };
  let serving = false;
  let reported: boolean | undefined = false;
  let reportedAt = time.now();
  const publication = new RtspPublication({
    rtsp: {
      publish: async () => {
        calls.publish += 1;
        serving = true;
        reported = true;
        reportedAt = time.now();
      },
      // The stream stops; the device simply never mentions it again.
      withdraw: async () => {
        calls.withdraw += 1;
        serving = false;
      },
    },
    reportedUrl: async () => DEVICE_URL,
    isPublished: () => reported,
    publishedReadingAt: () => reportedAt,
    now: time.now,
    wait: async () => {},
    probe: async () => (serving ? 200 : 404),
  });

  assert.equal(await publication.url(), DEVICE_URL);
  time.advance(60_000);
  await publication.release();
  assert.equal(calls.withdraw, 1);

  // The tile is opened again, and the reading on hand is two minutes old and about the last stream.
  time.advance(60_000);
  assert.equal(await publication.url(), DEVICE_URL);
  assert.equal(publication.isForeign, false, 'the app read its own withdrawn publication as a NAS\'s');
  assert.equal(calls.publish, 2, 'the camera was not published again, so nothing was serving');
});

test('a connected viewer holds the publication open, and the idle window counts from when they leave', async () => {
  const cam = fakeCamera(false);
  let watching = true;
  const { publication, time } = build(cam, { idleMs: 3000, isWatched: () => watching });

  await publication.url();
  time.advance(10_000);
  await new Promise((r) => setTimeout(r, 1200));
  assert.equal(cam.calls.withdraw, 0, 'Homey asks once per view; a viewer still connected is still watching');

  watching = false;
  await new Promise((r) => setTimeout(r, 1200));
  assert.equal(cam.calls.withdraw, 0, 'the window starts when the viewer leaves, not at the last ask');

  time.advance(4000);
  await new Promise((r) => setTimeout(r, 1200));
  assert.equal(cam.calls.withdraw, 1);
  await publication.release();
});

test('a reclaim nothing confirms stays owned, so the camera reporting itself published is not read as foreign', async () => {
  // Reported from the field: at start-up the app withdrew a publication it had left on, before the
  // station's session was up. The withdraw went nowhere and nothing could confirm it, yet ownership was
  // dropped. Half a minute later the station connected and reported the doorbell published; the next
  // viewer read that as somebody else's publication, and the idle window then left it on.
  const time = clock();
  const timers = scheduler();
  const lines: string[] = [];
  const owned: boolean[] = [];
  const calls = { publish: 0, withdraw: 0 };
  let reachable = false;
  let serving = true;
  let reported: boolean | undefined;
  let reportedAt = 0;
  const publication = new RtspPublication({
    rtsp: {
      publish: async () => {
        calls.publish += 1;
      },
      withdraw: async () => {
        calls.withdraw += 1;
        if (reachable) serving = false;
      },
    },
    reportedUrl: async () => DEVICE_URL,
    isPublished: () => reported,
    publishedReadingAt: () => reportedAt,
    onOwnership: (v) => owned.push(v),
    now: time.now,
    wait: async () => {},
    clock: timers,
    probe: async () => (serving ? 200 : 404),
    log: (...args) => lines.push(args.join(' ')),
  });

  await publication.reclaim();
  assert.equal(calls.withdraw, 1);
  assert.deepEqual(owned, [], 'an unconfirmed withdraw let go of the switch');
  assert.ok(lines.some((l) => l.includes('nothing confirms the camera stopped publishing')), lines.join('\n'));

  // The station comes up and reports the leftover publication, dated after the withdraw.
  time.advance(30_000);
  reachable = true;
  reported = true;
  reportedAt = time.now();

  assert.equal(await publication.url(), DEVICE_URL);
  assert.equal(publication.isForeign, false, 'the app read its own leftover publication as somebody else\'s');
  assert.equal(calls.publish, 1, 'a start after an unconfirmed withdraw skipped the publish');

  // Twenty minutes of watching, then the tile closes and the idle window withdraws it.
  time.advance(20 * 60_000);
  await publication.release();
  assert.equal(calls.withdraw, 2, 'the idle window left the publication on');
  assert.equal(serving, false);
  assert.deepEqual(owned, [true, false], 'the confirmed withdrawal did not release ownership');
});

test('after a confirmed withdraw, a "published" reading re-dated by a refresh is not read as somebody else\'s', async () => {
  // Reported from the field: a camera was withdrawn and confirmed off; 26 s later the next view found
  // the device record still saying "published" — re-stamped by a refresh, so dated after the withdraw —
  // read it as somebody else's publication, and its idle window left the camera publishing.
  const time = clock();
  const owned: boolean[] = [];
  const lines: string[] = [];
  const calls = { publish: 0, withdraw: 0 };
  let serving = false;
  let reported: boolean | undefined = false;
  let reportedAt = time.now();
  const refresh = () => (reportedAt = time.now());
  const publication = new RtspPublication({
    rtsp: {
      publish: async () => {
        calls.publish += 1;
        serving = true;
        reported = true;
        refresh();
      },
      withdraw: async () => {
        calls.withdraw += 1;
        serving = false;
      },
    },
    reportedUrl: async () => DEVICE_URL,
    isPublished: () => reported,
    publishedReadingAt: () => reportedAt,
    onOwnership: (v) => owned.push(v),
    now: time.now,
    wait: async () => {},
    probe: async () => (serving ? 200 : 404),
    log: (...args) => lines.push(args.join(' ')),
  });

  assert.equal(await publication.url(), DEVICE_URL);
  time.advance(60_000);
  await publication.release();
  assert.equal(calls.withdraw, 1);
  assert.deepEqual(owned, [true, false]);

  // A refresh re-stamps the unchanged "published" reading; then the camera is opened again.
  time.advance(26_000);
  refresh();
  assert.equal(await publication.url(), DEVICE_URL);
  assert.equal(publication.isForeign, false, 'a stale reading was read as somebody else\'s publication');
  assert.deepEqual(owned, [true, false, true], 'the app did not own the publication it serves');

  time.advance(60_000);
  await publication.release();
  assert.equal(calls.withdraw, 2, 'the idle window left the camera publishing');
});


test('an unreachable device gets no withdraw retry', async () => {
  const calls = { publish: 0, withdraw: 0 };
  const cam = {
    rtsp: {
      publish: async () => void (calls.publish += 1),
      withdraw: async () => void (calls.withdraw += 1),
    } satisfies RtspCapability,
    calls,
    isPublished: () => true,
  };
  const timers = scheduler();
  const { publication } = build(cam, { clock: timers, isReachable: () => false });

  await publication.reclaim();
  assert.equal(calls.withdraw, 1, 'the first withdraw was not sent');
  assert.equal(timers.pending(), 0, 'a retry was armed for a device that cannot be reached');
  assert.equal(publication.isPublished, true, 'the publication was not left owned');
});

/** A camera that answers its first `accepted` publishes with success, and every one after with `code`. */
function refusing(code: number | undefined, accepted = 0) {
  const cam = fakeCamera(false);
  const { publish } = cam.rtsp;
  const refuse = () => {
    throw new CommandResultError('T8000P0000000000', 1145, code, 1_000);
  };
  cam.rtsp.publish = async () => {
    if (cam.calls.publish < accepted) return publish();
    cam.calls.publish += 1;
    refuse();
  };
  return cam;
}

test('a publish the device refuses is given up, with no withdraw and the account named as the reason', async () => {
  const cam = refusing(-104);
  const owned: boolean[] = [];
  const timers = scheduler();
  const { publication } = build(cam, { clock: timers, onOwnership: (v) => owned.push(v) });

  assert.equal(await publication.url(), undefined);
  assert.equal(cam.calls.withdraw, 0, 'withdrew a switch that was never turned on');
  assert.equal(timers.pending(), 0, 'a withdraw retry was scheduled');
  assert.deepEqual(owned, [true, false]);
  assert.equal(publication.accountRefused, true);
});

test('a publish nobody answered is still withdrawn, and one the app made earlier too', async () => {
  const silent = refusing(undefined);
  const first = build(silent).publication;
  assert.equal(await first.url(), undefined);
  assert.equal(silent.calls.withdraw, 1, 'the camera may be on and was left on');
  assert.equal(first.accountRefused, false);

  // Owned already, so an earlier publish of this app may be the one that is on.
  const earlier = refusing(-104, 1);
  let serving = true;
  const { publication } = build(earlier, { served: () => (serving ? 200 : 404) });
  assert.equal(await publication.url(), DEVICE_URL);
  serving = false;
  earlier.rtsp.withdraw = async () => {
    earlier.calls.withdraw += 1;
    throw new Error('no answer');
  };
  await publication.release();
  assert.equal(await publication.url(), undefined);
  assert.equal(publication.accountRefused, true);
  assert.equal(earlier.calls.withdraw, 2, 'the earlier publish was forgotten and left on');
});
