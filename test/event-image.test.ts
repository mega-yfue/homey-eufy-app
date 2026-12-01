import { test } from 'vitest';
import assert from 'node:assert/strict';
import {
  DEFAULT_WAIT_SECONDS,
  EventImageWatch,
  MAX_WAIT_SECONDS,
  MIN_WAIT_SECONDS,
  POLL_MS,
  waitSecondsFrom,
} from '../lib/event-image.js';

/** A minimal buffer that passes the app's JPEG sniff: SOI marker … EOI marker. */
const jpeg = (tag: number) => Buffer.from([0xff, 0xd8, 0xff, tag, 0x00, 0xff, 0xd9]);

/**
 * A watch on a thumbnail a test moves by hand, with time driven rather than waited.
 *
 * The clock advances by whatever the watch sleeps, so a twenty-second window costs no wall time and
 * the number of looks is deterministic — which is what makes "it gave up at the deadline" testable.
 */
function harness(initial?: Buffer | Error) {
  let current: Buffer | Error | undefined = initial;
  let clock = 0;
  const looks: number[] = [];
  const watch = new EventImageWatch({
    read: async () => {
      looks.push(clock);
      if (current instanceof Error) throw current;
      if (current === undefined) throw new Error('No stored snapshot is available');
      return current;
    },
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
  });
  return {
    watch,
    looks,
    at: () => clock,
    retain: (value: Buffer | Error | undefined) => {
      current = value;
    },
  };
}

test('a wait argument is clamped into the bounds the card offers', () => {
  assert.equal(waitSecondsFrom(5), 5);
  assert.equal(waitSecondsFrom(0), MIN_WAIT_SECONDS);
  assert.equal(waitSecondsFrom(-10), MIN_WAIT_SECONDS);
  assert.equal(waitSecondsFrom(1000), MAX_WAIT_SECONDS);
  assert.equal(waitSecondsFrom(7.4), 7);
  // A missing or unreadable argument is a default, not a failure — the card still has to answer.
  assert.equal(waitSecondsFrom(undefined), DEFAULT_WAIT_SECONDS);
  assert.equal(waitSecondsFrom('soon'), DEFAULT_WAIT_SECONDS);
});

test('nothing outstanding is answered at once, without a look', async () => {
  // No detection has fired, so the retained thumbnail is as current as it will get. A Flow asking the
  // question should not be held for twenty seconds to be told so.
  const h = harness(jpeg(0x01));
  assert.equal(await h.watch.caughtUp(20_000), true);
  assert.equal(h.looks.length, 0);
  assert.equal(h.at(), 0);
});

test('the picture that replaces the one retained at the detection is the new one', async () => {
  const h = harness(jpeg(0x01));
  await h.watch.begin();
  assert.equal(h.watch.waiting, true);

  // The download lands two polls in — until then `snapshotStored()` keeps answering the OLD picture,
  // which is exactly the case the card exists for.
  const pending = h.watch.caughtUp(10_000);
  h.retain(jpeg(0x02));
  assert.equal(await pending, true);
  assert.equal(h.watch.waiting, false);
});

test('the same picture for the whole window is a no, not a hang', async () => {
  // A detection that brings no thumbnail at all. The Flow gets a real answer and can take its other
  // branch, rather than sitting until Homey abandons the card.
  const h = harness(jpeg(0x01));
  await h.watch.begin();
  const baseline = h.looks.length;
  assert.equal(await h.watch.caughtUp(2_000), false);
  assert.equal(h.at(), 2_000, 'the wait should stop at the deadline, not overshoot it');
  assert.equal(
    h.looks.length - baseline,
    2_000 / POLL_MS + 1,
    'one look per poll, plus the one at the deadline',
  );
  // Still outstanding: a picture that arrives late should still be recognised as this detection's.
  assert.equal(h.watch.waiting, true);
  h.retain(jpeg(0x02));
  assert.equal(await h.watch.caughtUp(1_000), true);
});

test('a camera with nothing retained yet is caught up by its first picture', async () => {
  // The first detection after a restart: `snapshotStored()` rejects until the download finishes, and
  // the picture that ends the rejection is the detection's own.
  const h = harness(undefined);
  await h.watch.begin();
  const pending = h.watch.caughtUp(10_000);
  h.retain(jpeg(0x07));
  assert.equal(await pending, true);
});

test('a failed download is not mistaken for the new picture', async () => {
  // Every way of having no usable picture reads the same here — a rejection, and bytes that are not a
  // bounded JPEG. Neither is the detection's thumbnail, so neither ends the wait.
  const h = harness(jpeg(0x01));
  await h.watch.begin();
  h.retain(new Error('download failed'));
  assert.equal(await h.watch.caughtUp(1_000), false);

  h.retain(Buffer.from([0x89, 0x50, 0x4e, 0x47]) as unknown as Buffer);
  assert.equal(await h.watch.caughtUp(1_000), false);

  h.retain(jpeg(0x02));
  assert.equal(await h.watch.caughtUp(1_000), true);
});

test('each detection is measured against the picture retained when IT fired', async () => {
  const h = harness(jpeg(0x01));
  await h.watch.begin();
  h.retain(jpeg(0x02));
  assert.equal(await h.watch.caughtUp(5_000), true);

  // The second detection: the picture from the first is now the baseline, so it does not count again.
  await h.watch.begin();
  assert.equal(await h.watch.caughtUp(1_000), false);
  h.retain(jpeg(0x03));
  assert.equal(await h.watch.caughtUp(1_000), true);
});

test('two waiters on one detection both settle on the picture', async () => {
  // The camera settles the tile on every detection and a Flow can be asking at the same time. Neither
  // is coordinated with the other, and both have to come back true.
  const h = harness(jpeg(0x01));
  await h.watch.begin();
  const tile = h.watch.caughtUp(20_000);
  const card = h.watch.caughtUp(5_000);
  h.retain(jpeg(0x02));
  assert.deepEqual(await Promise.all([tile, card]), [true, true]);
});

test('overlapping waiters share one look per poll', async () => {
  // A doorbell visit: several detection events and a Flow card, all waiting on a picture that never
  // comes. Uncoordinated, that was one read and one hash per waiter per poll.
  const h = harness(jpeg(0x01));
  await h.watch.begin();
  const baseline = h.looks.length;
  const waits = [h.watch.caughtUp(2_000), h.watch.caughtUp(2_000), h.watch.caughtUp(2_000)];
  assert.deepEqual(await Promise.all(waits), [false, false, false]);
  const looks = h.looks.slice(baseline);
  assert.equal(new Set(looks).size, looks.length, `two looks in one instant: ${looks.join(', ')}`);
  assert.ok(looks.length <= 2_000 / POLL_MS + 1, `${looks.length} looks for three waiters`);
});

test('each retained picture is shown once, however many callers ask', async () => {
  const { watch, retain } = harness(jpeg(1));
  // A detection decoded as motion and as a person, the picture landing, and a Flow card: all racing.
  assert.deepEqual(await Promise.all([watch.unshown(), watch.unshown(), watch.unshown()]), [true, false, false]);
  assert.equal(await watch.unshown(), false);
  retain(jpeg(2));
  assert.equal(await watch.unshown(), true);
  assert.equal(await watch.unshown(), false);
  // Nothing usable retained is nothing to show.
  retain(new Error('download failed'));
  assert.equal(await watch.unshown(), false);
});
