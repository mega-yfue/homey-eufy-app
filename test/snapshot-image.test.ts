import { test } from 'vitest';
import assert from 'node:assert/strict';
import { SnapshotImageSource } from '../lib/snapshot-image.js';
import { LastGoodImage } from '../lib/last-good-image.js';

/** A minimal buffer that passes the app's JPEG sniff: SOI marker … EOI marker. */
const jpeg = (tag: number) => Buffer.from([0xff, 0xd8, 0xff, tag, 0x00, 0xff, 0xd9]);

/** A camera whose retained thumbnail and last still a test moves by hand. */
function harness(initial?: Buffer | Error) {
  let thumbnail: Buffer | Error | undefined = initial;
  let taken: Buffer | undefined;
  let reads = 0;
  const source = new SnapshotImageSource({
    taken: () => taken,
    stored: async () => {
      reads += 1;
      if (thumbnail instanceof Error) throw thumbnail;
      if (thumbnail === undefined) throw new Error('No stored snapshot is available');
      return thumbnail;
    },
    unavailable: () => new Error('action unavailable'),
  });
  return {
    source,
    reads: () => reads,
    retain: (value: Buffer | Error | undefined) => {
      thumbnail = value;
    },
    press: (still: Buffer) => {
      taken = still;
    },
  };
}

test('the tile is seeded with the push thumbnail rather than starting blank', async () => {
  // A camera nobody has pressed the button on still has a picture of itself, and it costs a buffer
  // read to show it.
  const h = harness(jpeg(1));
  assert.deepEqual(await h.source.read(), jpeg(1));
  assert.equal(h.source.seeded, true);
});

test('a detection replacing the thumbnail does not move the Snapshot image', async () => {
  // The defect: the producer read the retained thumbnail on every render, so the Event image's new
  // picture became the Snapshot image's picture at the next redraw. The seed is taken once, and
  // after it this source refuses rather than reading the store again.
  const h = harness(jpeg(1));
  assert.deepEqual(await h.source.read(), jpeg(1));

  h.retain(jpeg(2));
  await assert.rejects(h.source.read(), /action unavailable/);
  // Refused without asking the store, so a detection cannot reach this image at all.
  assert.equal(h.reads(), 1);
});

test('the refusal leaves the tile showing the seed, not a placeholder', async () => {
  // The refusal is only meaningful through the cache every camera image is wrapped in: it keeps the
  // picture the tile already has, which is why nothing has to be pinned here to hold the seed.
  const h = harness(jpeg(1));
  const cache = new LastGoodImage({ produce: () => h.source.read(), placeholder: () => jpeg(9) });
  assert.deepEqual(await cache.get(), jpeg(1));

  h.retain(jpeg(2));
  assert.deepEqual(await cache.get(), jpeg(1));
});

test('a still that was taken wins, and every render after it', async () => {
  const h = harness(jpeg(1));
  await h.source.read();
  h.press(jpeg(5));
  assert.deepEqual(await h.source.read(), jpeg(5));
  // A newer thumbnail is still not this image's business.
  h.retain(jpeg(2));
  assert.deepEqual(await h.source.read(), jpeg(5));
  assert.equal(h.reads(), 1);
});

test('a still taken before any render means the thumbnail is never borrowed', async () => {
  const h = harness(jpeg(1));
  h.press(jpeg(5));
  assert.deepEqual(await h.source.read(), jpeg(5));
  assert.equal(h.reads(), 0);
  assert.equal(h.source.seeded, false);
});

test('a thumbnail that is not there yet is looked for again', async () => {
  // Nothing was borrowed, so nothing was seeded: a camera that has not pushed a detection yet gets
  // its seed from the first one that arrives, and only from that one.
  const h = harness(undefined);
  await assert.rejects(h.source.read(), /No stored snapshot/);
  assert.equal(h.source.seeded, false);

  h.retain(jpeg(3));
  assert.deepEqual(await h.source.read(), jpeg(3));
  h.retain(jpeg(4));
  await assert.rejects(h.source.read(), /action unavailable/);
});

test('a payload that is not a bounded JPEG is passed through but never counted as the seed', async () => {
  // The cache applies the same sniff on the way in, so a broken payload is refused in one place —
  // and a tile that was never given a picture must not be left thinking it has one.
  const h = harness(Buffer.from('<html>not a picture</html>'));
  await h.source.read();
  assert.equal(h.source.seeded, false);

  h.retain(jpeg(7));
  assert.deepEqual(await h.source.read(), jpeg(7));
  assert.equal(h.source.seeded, true);
});

test('a camera the SDK retains no thumbnail for has nothing to show until the button is pressed', async () => {
  const source = new SnapshotImageSource({
    taken: () => undefined,
    unavailable: () => new Error('action unavailable'),
  });
  await assert.rejects(source.read(), /action unavailable/);
});
