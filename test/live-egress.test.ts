import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { get, type IncomingMessage } from 'node:http';
import { LiveEgress, type EgressFormat } from '../lib/live-egress.js';
import type { LiveFrame, LiveSource } from '../lib/snapshot.js';

/**
 * The rules that keep video out of this app's memory, driven over a real socket.
 *
 * A media server in-process is the design this app rejected once already, and the three properties
 * that make this one different are behavioural rather than structural: the pull is LAZY (an unwatched
 * camera is never woken), SHARED (one pull, many viewers), and LOSSY (a slow viewer loses frames
 * rather than filling the heap). None of that is visible in a type, so it is asserted here.
 */

const SPS = Buffer.from([0, 0, 0, 1, 0x67, 0x42, 0xc0, 0x1e, 0xd9, 0x00, 0x80]);
const PPS = Buffer.from([0, 0, 0, 1, 0x68, 0xce, 0x3c, 0x80]);
const IDR = Buffer.from([0, 0, 0, 1, 0x65, 0x11, 0x22, 0x33]);
const DELTA = Buffer.from([0, 0, 0, 1, 0x41, 0x9a, 0x00]);

/** A camera under test: records that it was opened, and replays whatever the spec sends. */
function camera(failWhile?: () => boolean) {
  const listeners = new Map<string, ((arg: never) => void)[]>();
  let opens = 0;
  let stops = 0;
  const source: LiveSource = {
    stop: () => {
      stops += 1;
    },
    on(event: string, listener: (arg: never) => void) {
      listeners.set(event, [...(listeners.get(event) ?? []), listener]);
      return this;
    },
  } as LiveSource;
  return {
    open: async () => {
      opens += 1;
      // Stands in for the station: refused while a sibling holds it, exactly as the SDK words it.
      if (failWhile?.())
        throw new Error(
          "the station is already serving channel 4 to a viewer, and serves one camera at a time",
        );
      return source;
    },
    send: (frame: LiveFrame & { width?: number; height?: number }) =>
      listeners.get('video')?.forEach((l) => (l as (f: LiveFrame) => void)(frame)),
    /** Fire the SDK's battery-budget notice, and report whether anyone extended it. */
    budget: () => {
      let extended = 0;
      listeners
        .get('budget')
        ?.forEach((l) => (l as (n: { extend(): void }) => void)({ extend: () => (extended += 1) }));
      return extended;
    },
    get opens() {
      return opens;
    },
    get stops() {
      return stops;
    },
  };
}

/** Read from a URL until `enough` says so, or the response ends. */
function pull(url: string, enough: number | ((seen: Buffer) => boolean)): Promise<Buffer> {
  const done = typeof enough === 'number' ? (seen: Buffer) => seen.length >= enough : enough;
  return new Promise((resolve, reject) => {
    get(url, (res) => {
      const chunks: Buffer[] = [];
      let total = 0;
      res.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
        total += chunk.length;
        const seen = Buffer.concat(chunks);
        if (done(seen)) {
          res.destroy();
          resolve(seen);
        }
      });
      res.on('end', () => resolve(Buffer.concat(chunks)));
      res.on('error', () => resolve(Buffer.concat(chunks)));
    }).on('error', reject);
  });
}

const keyframe = (width = 1920, height = 1080) => ({
  keyframe: true,
  data: Buffer.concat([SPS, PPS, IDR]),
  width,
  height,
});

async function serve(format: EgressFormat) {
  const cam = camera();
  const lines: string[] = [];
  const egress = new LiveEgress(format, (message) => lines.push(message));
  const url = await egress.publish(cam.open);
  return { cam, egress, url, lines };
}

test('the camera is not opened until someone watches', async () => {
  const { cam, egress } = await serve('fmp4');
  assert.equal(cam.opens, 0, 'publishing a URL must not wake a camera');
  egress.close();
});

test('the codec the frames carry is reported once per pull, and again when it changes', async () => {
  // A raw stream's demuxer is fixed at registration, before any frame arrives; the frames are the only
  // place a camera states its codec, so the egress is where it is learned.
  const cam = camera();
  const heard: string[] = [];
  const egress = new LiveEgress('raw');
  const url = await egress.publish(cam.open, (codec) => heard.push(codec));
  const body = pull(url, (seen) => seen.length > 0);
  await new Promise((r) => setTimeout(r, 60));

  cam.send({ ...keyframe(), codec: 'h265' });
  cam.send({ keyframe: false, data: DELTA, codec: 'h265' });
  cam.send({ ...keyframe(), codec: 'h264' });
  await body;

  assert.deepEqual(heard, ['h265', 'h264']);
  egress.close();
});

test('a viewer gets an init segment and then fragments', async () => {
  const { cam, egress, url } = await serve('fmp4');
  const body = pull(url, (seen) => seen.includes(Buffer.from('moof', 'latin1')));
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(cam.opens, 1, 'the first viewer opens the pull');

  // Two keyframes at a settled geometry, then the fragments that follow.
  cam.send(keyframe());
  cam.send(keyframe());
  cam.send({ keyframe: false, data: DELTA });
  const bytes = await body;

  assert.ok(bytes.includes(Buffer.from('ftyp', 'latin1')), 'no init segment');
  assert.ok(bytes.includes(Buffer.from('avcC', 'latin1')), 'no codec configuration');
  assert.ok(bytes.includes(Buffer.from('moof', 'latin1')), 'no fragment followed');
  egress.close();
});

test('an H.265 camera is served as hvc1, so no demuxer has to be named before the first frame', async () => {
  // A raw demuxer is fixed at registration, before any frame says which codec the camera sends, and a
  // camera behind a HomeBase S1 Pro sends H.265. The init segment is what names it to the player.
  const { cam, egress, url } = await serve('fmp4');
  const body = pull(url, (seen) => seen.includes(Buffer.from('moof', 'latin1')));
  await new Promise((r) => setTimeout(r, 60));

  const hevc = { keyframe: true, data: readFileSync('test/fixtures/hevc-1080p-keyframe.h265'), width: 1920, height: 1080 };
  cam.send(hevc);
  cam.send(hevc);
  const bytes = await body;

  assert.ok(bytes.includes(Buffer.from('hvc1', 'latin1')), 'the sample entry must name H.265');
  assert.ok(bytes.includes(Buffer.from('hvcC', 'latin1')), 'no H.265 codec configuration');
  assert.ok(!bytes.includes(Buffer.from('avc1', 'latin1')), 'an H.265 stream must not be declared H.264');
  egress.close();
});

test('the geometry has to hold before an init segment is pinned', async () => {
  // These cameras ramp resolution at startup. An init segment states the geometry once, so pinning
  // the first one seen means every viewer plays a stream whose header is a lie.
  const { cam, egress, url } = await serve('fmp4');
  const body = pull(url, (seen) => seen.includes(Buffer.from('moof', 'latin1')));
  await new Promise((r) => setTimeout(r, 60));

  cam.send(keyframe(1920, 1080));
  cam.send(keyframe(2560, 1440)); // the ramp — geometry changed, so the count restarts
  cam.send(keyframe(2560, 1440));
  cam.send(keyframe(2560, 1440));
  const bytes = await body;

  const tkhd = bytes.indexOf(Buffer.from('tkhd', 'latin1'));
  assert.ok(tkhd > 0, 'no track header');
  assert.equal(bytes.readUInt32BE(tkhd + 80) >>> 16, 2560, 'the settled width, not the first one seen');
  egress.close();
});

test('one pull feeds every viewer', async () => {
  const { cam, egress, url } = await serve('fmp4');
  const seenInit = (seen: Buffer) => seen.includes(Buffer.from('ftyp', 'latin1'));
  const first = pull(url, seenInit);
  const second = pull(url, seenInit);
  await new Promise((r) => setTimeout(r, 80));

  assert.equal(cam.opens, 1, 'a second viewer must not open a second P2P session');
  cam.send(keyframe());
  cam.send(keyframe());
  assert.ok((await first).length > 0);
  assert.ok((await second).length > 0);
  egress.close();
});

test('a viewer joining late is primed on a keyframe, not mid-GOP', async () => {
  const { cam, egress, url } = await serve('fmp4');
  const early = pull(url, (seen) => seen.includes(Buffer.from('ftyp', 'latin1')));
  await new Promise((r) => setTimeout(r, 60));
  cam.send(keyframe());
  cam.send(keyframe());
  await early;

  const late = pull(url, (seen) => seen.includes(Buffer.from('ftyp', 'latin1')));
  await new Promise((r) => setTimeout(r, 60));
  cam.send({ keyframe: false, data: DELTA }); // must not be the first thing a new viewer sees
  cam.send(keyframe());
  const bytes = await late;
  assert.ok(bytes.includes(Buffer.from('ftyp', 'latin1')), 'a late viewer must be given the init segment');
  egress.close();
});

test('raw passes the camera bytes through untouched, once a keyframe has arrived', async () => {
  // `createVideoOther` documents a `demuxer` of 'h264' or 'h265' for raw streams, which is what the
  // camera already sends — the container is skippable if the frontend really does that.
  const { cam, egress, url } = await serve('raw');
  const body = pull(url, 20);
  await new Promise((r) => setTimeout(r, 60));

  cam.send({ keyframe: false, data: DELTA }); // before any keyframe: not a place to start decoding
  cam.send(keyframe());
  const bytes = await body;

  assert.ok(bytes.subarray(0, 4).equals(Buffer.from([0, 0, 0, 1])), 'raw must begin on a start code');
  assert.ok(bytes.includes(Buffer.from([0x67, 0x42])), 'and carry the parameter sets in-band');
  assert.ok(!bytes.includes(Buffer.from('ftyp', 'latin1')), 'raw is not wrapped');
  egress.close();
});

test('closing stops the pull rather than leaving a camera streaming', async () => {
  const { cam, egress, url } = await serve('fmp4');
  void pull(url, 10_000);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(cam.opens, 1);

  egress.close();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(cam.stops, 1, 'the live consumer must be released');
});

test('a player that leaves before the pull opens does not leave the camera streaming', async () => {
  // Opening a camera takes seconds, and a tile closed inside them used to find no source to stop: the
  // pull then landed with nobody watching and nothing left to end it.
  const cam = camera();
  let opened!: () => void;
  const gate = new Promise<void>((resolve) => (opened = resolve));
  const egress = new LiveEgress('raw');
  const url = await egress.publish(async () => {
    await gate;
    return cam.open();
  });
  const req = get(url).on('error', () => {});
  await new Promise((r) => setTimeout(r, 60));
  req.destroy();
  await new Promise((r) => setTimeout(r, 60));
  opened();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(cam.opens, 1);
  assert.equal(cam.stops, 1, 'the pull opened after its only viewer had gone, and was kept');
  egress.close();
});

test('unpublish stops the pull and forgets the URL', async () => {
  const { cam, egress, url } = await serve('raw');
  void pull(url, 10_000);
  await new Promise((r) => setTimeout(r, 60));
  egress.unpublish(url);
  assert.equal(cam.stops, 1);
  const status = await new Promise<number | undefined>((resolve) => get(url, (res) => resolve(res.statusCode)));
  assert.equal(status, 404);
  egress.close();
});

test('a player that connects and leaves says so once, with what it was sent', async () => {
  // The three unknowns on a Homey fail identically in a silent log: never pulled, pulled the wrong
  // path, or pulled and refused to demux. Each has to be one distinguishable line — and `res` fires
  // both `close` and `error` on a bad exit, so the leave must not print twice.
  const { cam, egress, url, lines } = await serve('raw');
  const body = pull(url, (seen) => seen.length > 0);
  await new Promise((r) => setTimeout(r, 60));
  cam.send(keyframe());
  await body;
  await new Promise((r) => setTimeout(r, 60));

  const connected = lines.filter((l) => l.includes('a player connected'));
  const left = lines.filter((l) => l.includes('the player left'));
  assert.equal(connected.length, 1, lines.join('\n'));
  assert.equal(left.length, 1, lines.join('\n'));
  assert.match(left[0]!, /1 frame\(s\)/);
  assert.ok(
    lines.some((l) => l.includes('first raw bytes written')),
    lines.join('\n'),
  );
  // What the player was handed first, since "bytes were written" does not say what it judged.
  assert.ok(
    lines.some((l) => /that first frame: .*4-byte start code at offset 0, 3 NAL\(s\) with headers 6742 68ce 6511/.test(l)),
    lines.join('\n'),
  );
  egress.close();
});

test('a pull for a path that was never published is not silent', async () => {
  const { egress, url, lines } = await serve('raw');
  await pull(`${url.replace(/[^/]+$/, '')}not-a-real-path`, () => false);
  assert.ok(
    lines.some((l) => l.includes('404')),
    lines.join('\n'),
  );
  egress.close();
});

test('a battery budget is extended while someone is watching, and not when nobody is', async () => {
  // A battery camera's pull is bounded: ~45s, a short grace, then the SDK stops it to save the cell.
  // Unanswered, a watched stream dies every ~55s and the player reconnects into a fresh pull — which
  // is exactly what a Homey Pro logged. The question is "is anyone watching", and only the feed knows.
  const { cam, egress, url } = await serve('raw');
  const body = pull(url, (seen) => seen.length > 0);
  await new Promise((r) => setTimeout(r, 60));
  cam.send(keyframe());
  await body;

  assert.equal(cam.budget(), 1, 'a watched stream must be kept alive');

  // The viewer leaves; the same notice must now go unanswered so the pull stops on its own.
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(cam.budget(), 0, 'a battery must not be spent on a stream nobody is watching');
  egress.close();
});

test('a player that stops reading is bounded, not buffered', async () => {
  // A slow socket must not become this app's memory problem — the rule the whole egress exists to keep.
  // This covers a reader that stops entirely; a reader that is merely SLOWER than the camera stalls in
  // the socket's own write queue instead, which is why `queued()` reads both buffers.
  const { cam, egress, url, lines } = await serve('raw');

  // Not awaited: headers do not flush until the first frame, so waiting for the response here would
  // deadlock against the frames below. The server has the viewer as soon as the request lands.
  let stalled: IncomingMessage | undefined;
  const req = get(url, (res) => {
    stalled = res;
    res.pause(); // connected, and never reads a byte
  });
  req.on('error', () => {});
  await new Promise((r) => setTimeout(r, 60));

  cam.send(keyframe());
  const megabyte = Buffer.concat([DELTA, Buffer.alloc(1024 * 1024)]);
  for (let i = 0; i < 12; i++) {
    cam.send({ keyframe: false, data: megabyte });
    await new Promise((r) => setTimeout(r, 5));
  }

  assert.ok(
    lines.some((l) => l.includes('is behind')),
    `a stalled player was never bounded:\n${lines.join('\n')}`,
  );
  stalled?.destroy();
  req.destroy();
  egress.close();
});

test('a stalled player stays bounded across keyframes, rather than growing by one GOP each', async () => {
  // Measured on a Homey Pro: a player that stopped reading after the init segment, and the backlog
  // logged at 4, 4.8, 5.5 … 19 MB, one line per keyframe. Dropping to the next keyframe only bounds
  // anything if the keyframe is not then written into the same full queue.
  const { cam, egress, url, lines } = await serve('raw');

  let stalled: IncomingMessage | undefined;
  const req = get(url, (res) => {
    stalled = res;
    res.pause();
  });
  req.on('error', () => {});
  await new Promise((r) => setTimeout(r, 60));

  const megabyte = Buffer.alloc(1024 * 1024);
  for (let gop = 0; gop < 8; gop++) {
    cam.send({ ...keyframe(), data: Buffer.concat([keyframe().data, megabyte]) });
    for (let i = 0; i < 4; i++) {
      cam.send({ keyframe: false, data: Buffer.concat([DELTA, megabyte]) });
      await new Promise((r) => setTimeout(r, 5));
    }
  }

  const queued = lines.flatMap((l) => /\((\d+) B queued\)/.exec(l)?.[1] ?? []).map(Number);
  assert.ok(queued.length > 0, `a stalled player was never bounded:\n${lines.join('\n')}`);
  assert.ok(
    Math.max(...queued) < 6 * 1024 * 1024,
    `a stalled player kept being refilled:\n${lines.join('\n')}`,
  );
  stalled?.destroy();
  req.destroy();
  egress.close();
});

test('the pull is released the moment the last viewer goes, not lingered on', async () => {
  // A station serves ONE camera at a time and the SDK decides by consumer count: a sibling pull with
  // no consumers is dropped so the camera somebody just asked for can start. Holding the consumer
  // through a local grace period made an unwatched camera look watched, and the next camera opened was
  // refused — "the station is already serving channel N to a viewer", 3.6s after the player left.
  const { cam, egress, url } = await serve('raw');
  const body = pull(url, (seen) => seen.length > 0);
  await new Promise((r) => setTimeout(r, 60));
  cam.send(keyframe());
  await body;

  // No timers advanced, no grace waited out: by the time the socket is gone the pull must be too.
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(cam.stops, 1, 'the pull outlived its last viewer and would block a sibling camera');
  egress.close();
});

test('a refused camera can be opened again once the station frees up', async () => {
  // The first failure used to be cached: `starting` kept the rejected promise, so every later viewer
  // awaited the same rejection and the retry never reached the SDK — no "opening the camera pull"
  // line, just the identical error forever. Hardware showed four refusals in 20s after one failure.
  let busy = true;
  const cam = camera(() => busy);
  const egress = new LiveEgress('raw', () => {});
  const url = await egress.publish(cam.open);

  await pull(url, () => false); // refused: the station is busy
  assert.equal(cam.opens, 1);

  busy = false;
  const body = pull(url, (seen) => seen.length > 0);
  await new Promise((r) => setTimeout(r, 60));
  cam.send(keyframe());
  assert.ok((await body).length > 0, 'a camera refused once could never be opened again');
  assert.equal(cam.opens, 2, 'the retry never reached the camera');
  egress.close();
});

test('a player that leaves while the station is busy is not retried for', async () => {
  const first = camera();
  const egress = new LiveEgress('raw', () => {});
  const firstUrl = await egress.publish(first.open);
  const second = camera(() => first.stops === 0);
  const secondUrl = await egress.publish(async () => {
    await new Promise((r) => setTimeout(r, 80)); // the refusal takes a moment to come back
    return second.open();
  });

  const watcher = get(firstUrl, (res) => res.resume());
  watcher.on('error', () => {}); // destroyed at the end; a hang-up is the point, not a failure
  await new Promise((r) => setTimeout(r, 80));
  const leaver = get(secondUrl, (res) => res.resume());
  leaver.on('error', () => {});
  await new Promise((r) => setTimeout(r, 30));
  leaver.destroy();
  await new Promise((r) => setTimeout(r, 200));

  assert.equal(second.opens, 1, 'the pull was reopened for a player that had gone');
  assert.equal(first.stops, 0, 'a camera someone is watching was stopped for nobody');
  watcher.destroy();
  egress.close();
});

test('opening a second camera stops the first, which is holding the station', async () => {
  // A station serves one camera at a time and the SDK leaves the arbitration to its owner, because
  // only the owner can see who is attached to each pull. The newest request wins: the tile someone
  // just opened is the one being looked at, and the one they left is not.
  const first = camera();
  const lines: string[] = [];
  const egress = new LiveEgress('raw', (message) => lines.push(message));
  const firstUrl = await egress.publish(first.open);

  // The second camera is refused for as long as the first still holds its pull.
  const second = camera(() => first.stops === 0);
  const secondUrl = await egress.publish(second.open);

  // Held open, not read-then-destroyed: a viewer that has already left releases the pull, and then
  // there is no contention left for this spec to be about.
  const watcher = get(firstUrl, (res) => res.resume());
  await new Promise((r) => setTimeout(r, 80));
  first.send(keyframe());
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(first.stops, 0, 'the first camera must still hold the station');

  // The refusal, the sibling being stopped and the retry all have to land before the keyframe, or the
  // frame arrives at a feed that has not opened yet and the read below waits for bytes never sent.
  const body = pull(secondUrl, (seen) => seen.length > 0);
  await new Promise((r) => setTimeout(r, 150));
  second.send(keyframe());
  assert.ok((await body).length > 0, 'the second camera never got the station');
  assert.equal(second.opens, 2, 'the retry after yielding the station never happened');
  watcher.destroy();
  assert.equal(first.stops, 1, 'the first camera kept holding the station');
  assert.ok(
    lines.some((l) => l.includes('another camera was opened')),
    lines.join('\n'),
  );
  egress.close();
});

test('stopFeed closes the pull behind one URL, leaving the others alone', async () => {
  // The switched-off case: a camera being watched over the local path has an open P2P pull, and
  // nothing but a viewer leaving used to close it. `close()` is too broad — the other cameras are
  // still legitimately streaming — so one URL has to be stoppable on its own.
  const first = camera();
  const second = camera();
  const egress = new LiveEgress('fmp4', () => {});
  const a = await egress.publish(first.open);
  const b = await egress.publish(second.open);

  void pull(a, 10_000);
  void pull(b, 10_000);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(first.opens, 1);
  assert.equal(second.opens, 1);

  egress.stopFeed(a, 'the camera was switched off');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(first.stops, 1, 'the named pull is released');
  assert.equal(second.stops, 0, 'and only that one');

  egress.close();
});

test('stopFeed is silent about a URL that is not serving', async () => {
  // Registered-but-never-opened is the ordinary case — a camera switched off before anyone watched
  // it — and an unknown URL should not throw either.
  const { cam, egress, url } = await serve('fmp4');
  egress.stopFeed(url, 'the camera was switched off');
  egress.stopFeed(`${url.slice(0, url.lastIndexOf('/'))}/nonexistent`, 'nothing here');
  assert.equal(cam.stops, 0);
  assert.equal(cam.opens, 0);
  egress.close();
});

test('a camera refused while off can be opened once it is switched back on', async () => {
  // The thunk refuses while the camera is off. That rejection must not be cached: a viewer arriving
  // after it is switched on again has to reach the camera, which is the same trap the station-refusal
  // path already documents.
  let off = true;
  const cam = camera();
  const egress = new LiveEgress('fmp4', () => {});
  const url = await egress.publish(async () => {
    if (off) throw new Error('this camera is switched off');
    return cam.open();
  });

  await pull(url, 1).catch(() => undefined);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(cam.opens, 0, 'an off camera is never opened');

  off = false;
  void pull(url, 10_000);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(cam.opens, 1, 'switched on again, the next viewer reaches it');

  egress.close();
});
