import { test } from 'vitest';
import assert from 'node:assert/strict';
import { LastGoodImage, isBoundedJpeg } from '../lib/last-good-image.js';
import { PLACEHOLDER_JPEG } from '../lib/placeholder-image.js';

/** A minimal buffer that passes the JPEG sniff: SOI marker + a byte. */
const jpeg = (tag: number) => Buffer.from([0xff, 0xd8, 0xff, tag]);

test('a bounded JPEG is recognised, and everything else is refused', () => {
  assert.ok(isBoundedJpeg(jpeg(0x01)));
  assert.ok(!isBoundedJpeg(Buffer.from([0x89, 0x50, 0x4e, 0x47])), 'a PNG is not a JPEG');
  assert.ok(!isBoundedJpeg(Buffer.from([])), 'empty is not a JPEG');
  assert.ok(!isBoundedJpeg('not a buffer' as unknown), 'a string is not a JPEG');
  assert.ok(!isBoundedJpeg(jpeg(0x01), 2), 'over the size cap is refused');
});

test('the placeholder is itself a valid JPEG, so the fallback is never broken', () => {
  assert.ok(isBoundedJpeg(PLACEHOLDER_JPEG), 'the embedded placeholder must be a JPEG');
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

test('with nothing good ever produced, the placeholder is served', async () => {
  const img = new LastGoodImage({ produce: async () => { throw new Error('never worked'); } });
  assert.equal(await img.get(), PLACEHOLDER_JPEG);
  assert.equal(img.hasLastGood, false);
});

test('a custom placeholder is honoured', async () => {
  const placeholder = jpeg(0xee);
  const img = new LastGoodImage({ produce: async () => undefined, placeholder });
  assert.equal(await img.get(), placeholder);
});
