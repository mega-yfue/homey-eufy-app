import { test } from 'vitest';
import assert from 'node:assert/strict';
import { isCloud, supportsLiveSnapshot, supportsLiveVideo, supportsLocalServer } from '../lib/platform.js';

test('Homey Cloud is recognised', () => {
  assert.equal(isCloud({ platform: 'cloud' }), true);
});

test('Homey Pro is not cloud', () => {
  assert.equal(isCloud({ platform: 'local' }), false);
});

test('an unreported platform is treated as local, not cloud', () => {
  // `platform` is optional and absent on older firmware, from before Homey Cloud existed. Guessing
  // "cloud" there would silently disable media on a Pro that simply did not say what it was.
  assert.equal(isCloud({}), false);
  assert.equal(isCloud(undefined), false);
  assert.equal(supportsLiveVideo({}), true);
});

test('live video is Pro-only — the app cannot host the HLS endpoint on Cloud', () => {
  assert.equal(supportsLiveVideo({ platform: 'local' }), true);
  assert.equal(supportsLiveVideo({ platform: 'cloud' }), false);
});

test('a local HTTP listener is Pro-only', () => {
  assert.equal(supportsLocalServer({ platform: 'local' }), true);
  assert.equal(supportsLocalServer({ platform: 'cloud' }), false);
});

test('on-demand snapshots are Pro-only, but stored ones are not gated at all', () => {
  // snapshotStored() does no network, P2P or transcoding, so it needs no gate — its absence from
  // this module is the point.
  assert.equal(supportsLiveSnapshot({ platform: 'local' }), true);
  assert.equal(supportsLiveSnapshot({ platform: 'cloud' }), false);
});

test('every gate agrees with isCloud, so there is one decision and not four', () => {
  for (const platform of ['local', 'cloud'] as const) {
    const host = { platform };
    const gates = [supportsLiveVideo(host), supportsLocalServer(host), supportsLiveSnapshot(host)];
    assert.deepEqual(new Set(gates).size, 1, `gates disagree on ${platform}`);
    assert.equal(gates[0], !isCloud(host));
  }
});
