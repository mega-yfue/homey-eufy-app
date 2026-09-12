import { test } from 'vitest';
import assert from 'node:assert/strict';
import { LastGoodImage, isBoundedJpeg } from '../lib/last-good-image.js';
import {
  PLACEHOLDER_DISABLED_JPEG,
  PLACEHOLDER_OFFLINE_JPEG,
  PLACEHOLDER_UNAVAILABLE_JPEG,
} from '../lib/placeholder-image.js';

/** A minimal buffer that passes the JPEG sniff: SOI marker … EOI marker, > 5 bytes. */
const jpeg = (tag: number) => Buffer.from([0xff, 0xd8, 0xff, tag, 0x00, 0xff, 0xd9]);

test('a bounded JPEG is recognised, and everything else is refused', () => {
  assert.ok(isBoundedJpeg(jpeg(0x01)));
  assert.ok(!isBoundedJpeg(Buffer.from([0x89, 0x50, 0x4e, 0x47])), 'a PNG is not a JPEG');
  assert.ok(!isBoundedJpeg(Buffer.from([])), 'empty is not a JPEG');
  assert.ok(!isBoundedJpeg('not a buffer' as unknown), 'a string is not a JPEG');
  assert.ok(!isBoundedJpeg(jpeg(0x01), 2), 'over the size cap is refused');
  // The EOI check: a truncated capture with the right start but no end marker is refused.
  assert.ok(!isBoundedJpeg(Buffer.from([0xff, 0xd8, 0xff, 0x01, 0x00, 0x00])), 'no EOI marker is refused');
});

test('every embedded placeholder is a valid JPEG, so the fallback is never broken', () => {
  for (const p of [PLACEHOLDER_UNAVAILABLE_JPEG, PLACEHOLDER_DISABLED_JPEG, PLACEHOLDER_OFFLINE_JPEG]) {
    assert.ok(isBoundedJpeg(p), 'an embedded placeholder must be a bounded JPEG');
  }
});

test('a fresh JPEG is served and remembered', async () => {
  const fresh = jpeg(0xaa);
  const img = new LastGoodImage({ produce: async () => fresh });
  assert.equal(await img.get(), fresh);
  assert.equal(img.hasLastGood, true);
});

test('a failed producer falls back to the last good image', async () => {
  const good = jpeg(0xbb);
  let mode: 'ok' | 'throw' = 'ok';
  const img = new LastGoodImage({ produce: async () => (mode === 'ok' ? good : Promise.reject(new Error('offline'))) });

  assert.equal(await img.get(), good, 'first render captures a real picture');
  mode = 'throw';
  assert.equal(await img.get(), good, 'a later failure serves the last good picture, not a broken image');
});

test('a producer returning a non-JPEG does not poison the cache', async () => {
  const good = jpeg(0xcc);
  let out: unknown = good;
  const img = new LastGoodImage({ produce: async () => out });

  assert.equal(await img.get(), good);
  out = Buffer.from('an error page, not an image');
  assert.equal(await img.get(), good, 'a malformed payload is ignored in favour of the last good one');
});

test('with nothing good ever produced, the default placeholder is served', async () => {
  const img = new LastGoodImage({ produce: async () => { throw new Error('never worked'); } });
  assert.equal(await img.get(), PLACEHOLDER_UNAVAILABLE_JPEG);
  assert.equal(img.hasLastGood, false);
});

test('the placeholder resolver is consulted at serve time, so it can vary by state', async () => {
  let state: 'off' | 'offline' = 'off';
  const img = new LastGoodImage({
    produce: async () => undefined,
    placeholder: () => (state === 'off' ? PLACEHOLDER_DISABLED_JPEG : PLACEHOLDER_OFFLINE_JPEG),
  });
  assert.equal(await img.get(), PLACEHOLDER_DISABLED_JPEG);
  state = 'offline';
  assert.equal(await img.get(), PLACEHOLDER_OFFLINE_JPEG, 'resolved fresh each time, not fixed at construction');
});

test('a producer that keeps failing the same way is logged once, not per render', async () => {
  // Homey calls the producer on every render of the tile. A camera that has simply not been
  // triggered yet fails every one of them identically — on real hardware that was an eight-line
  // stack per render, per dashboard, for cameras that were working exactly as intended.
  const lines: string[] = [];
  const failure = Object.assign(new Error('No stored snapshot is available'), {
    name: 'StoredSnapshotUnavailableError',
  });
  let fail: Error | undefined = failure;
  const img = new LastGoodImage({
    produce: async () => {
      if (fail) throw fail;
      return jpeg(0xdd);
    },
    log: (...args: unknown[]) => lines.push(String(args[0])),
  });

  for (let i = 0; i < 5; i++) await img.get();
  assert.equal(lines.length, 1, 'the first one says everything the fifth would');
  assert.match(lines[0] ?? '', /not logged again/);

  // A different reason is news.
  fail = new Error('camera is offline');
  await img.get();
  assert.equal(lines.length, 2);

  // And so is a failure that follows a picture: the condition changed, twice.
  fail = undefined;
  await img.get();
  fail = failure;
  await img.get();
  assert.equal(lines.length, 3);
});

test('a producer returning junk is also only reported once', async () => {
  const lines: string[] = [];
  const img = new LastGoodImage({
    produce: async () => Buffer.from('an error page, not an image'),
    log: (...args: unknown[]) => lines.push(String(args[0])),
  });
  await img.get();
  await img.get();
  assert.equal(lines.length, 1);
});
