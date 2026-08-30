import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { boxType, openLiveMux, type MuxHandlers } from '../lib/live-mux.js';
import type { LiveFrame, LiveSource } from '../lib/snapshot.js';

/** A real Baseline keyframe captured from hardware — the same fixture the snapshot decoder uses. */
const KEYFRAME = readFileSync('test/fixtures/baseline-keyframe.h264');
/** A stand-in delta frame: one non-IDR NALU. Content is irrelevant to the grouping logic. */
const DELTA = Buffer.from([0, 0, 0, 1, 0x41, 0x9a, 0x21, 0x6c, 0x42, 0xff]);

function fakeLive() {
  const listeners = new Map<string, ((arg: never) => void)[]>();
  let stopped = 0;
  const source: LiveSource = {
    stop: () => void (stopped += 1),
    on(event: string, listener: (arg: never) => void) {
      listeners.set(event, [...(listeners.get(event) ?? []), listener]);
      return source;
    },
  } as LiveSource;
  return {
    source,
    stopped: () => stopped,
    frame(frame: LiveFrame) {
      for (const l of listeners.get('video') ?? []) (l as (f: LiveFrame) => void)(frame);
    },
  };
}

function collect() {
  const inits: Buffer[] = [];
  const fragments: [Buffer, number][] = [];
  const errors: unknown[] = [];
  let ended = 0;
  const handlers: MuxHandlers = {
    onInit: (d) => void inits.push(d),
    onFragment: (d, s) => void fragments.push([d, s]),
    onEnd: () => void (ended += 1),
    onError: (e) => void errors.push(e),
  };
  return { handlers, inits, fragments, errors, ended: () => ended };
}

test('a real keyframe muxes to a served init and keyframe-bounded fragments', async () => {
  const live = fakeLive();
  const out = collect();
  const close = await openLiveMux(async () => live.source, out.handlers);

  // GOP 1: keyframe + deltas. Nothing is emitted until the NEXT keyframe closes the group.
  live.frame({ keyframe: true, data: KEYFRAME });
  live.frame({ keyframe: false, data: DELTA });
  live.frame({ keyframe: false, data: DELTA });
  assert.equal(out.fragments.length, 0, 'a group is open until the next keyframe');

  // GOP 2 begins: the first group is fed and served.
  live.frame({ keyframe: true, data: KEYFRAME });
  assert.equal(out.inits.length, 1, 'one init, from the first mux');
  assert.equal(boxType(out.inits[0]!), 'ftyp');
  assert.equal(out.fragments.length, 1, 'one fragment per GOP');
  assert.equal(boxType(out.fragments[0]![0]), 'moof');
  assert.ok(out.fragments[0]![1] > 0, 'a real duration');
  assert.deepEqual(out.errors, []);

  await close();
  assert.equal(live.stopped(), 1);
  assert.equal(out.ended(), 1);
});

test('frames before the first keyframe are dropped, since nothing can decode them', async () => {
  const live = fakeLive();
  const out = collect();
  const close = await openLiveMux(async () => live.source, out.handlers);

  live.frame({ keyframe: false, data: DELTA });
  live.frame({ keyframe: false, data: DELTA });
  live.frame({ keyframe: true, data: KEYFRAME });
  live.frame({ keyframe: true, data: KEYFRAME });

  assert.equal(out.fragments.length, 1);
  // The fragment holds the first GOP only — the pre-keyframe deltas never entered it.
  assert.equal(boxType(out.fragments[0]![0]), 'moof');
  await close();
});

test('closing is idempotent and destroys the muxer, whose timer would otherwise pin the process', async () => {
  const live = fakeLive();
  const out = collect();
  const close = await openLiveMux(async () => live.source, out.handlers);
  await close();
  await close();
  assert.equal(live.stopped(), 1, 'stopped once, not twice');
  assert.equal(out.ended(), 1, 'ended once, not twice');
});
