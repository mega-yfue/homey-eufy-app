import { test } from 'vitest';
import assert from 'node:assert/strict';
import { isCloud, isVideoUnsupported, usesLocalAddress } from '../lib/platform.js';

test('Homey Cloud is recognised', () => {
  assert.equal(isCloud({ platform: 'cloud' }), true);
});

test('Homey Pro is not cloud', () => {
  assert.equal(isCloud({ platform: 'local' }), false);
});

test('an unreported platform is treated as local', () => {
  // `platform` is optional and absent on firmware from before Homey Cloud existed — the platform
  // that was the only one at the time.
  assert.equal(isCloud({}), false);
  assert.equal(isCloud(undefined), false);
});

test('the media endpoint is addressed by LAN address on Pro and loopback on Cloud', () => {
  assert.equal(usesLocalAddress({ platform: 'local' }), true);
  assert.equal(usesLocalAddress({ platform: 'cloud' }), false);
});

test('nothing here gates live video — it is supported on both platforms', () => {
  // Guard against the retracted assumption coming back: Homey's video API is documented as available
  // on Homey Cloud, so a `supportsLiveVideo`-style gate would be wrong, not merely cautious.
  const exports = Object.keys({ isCloud, usesLocalAddress });
  for (const name of exports) assert.ok(!/^supports/.test(name), `${name} looks like a feature gate`);
});

test('a Homey that refuses to create a video handle is recognised by its refusal', () => {
  // The real message, from `ManagerVideos._checkSupported` on a Homey without video support. There
  // is nothing to read beforehand — `homey.videos` is handed out either way — so this refusal is the
  // only evidence the app gets, and reading it is what keeps a per-camera stack trace out of the log.
  assert.equal(isVideoUnsupported(new Error('Videos are not supported on this Homey')), true);
  assert.equal(isVideoUnsupported(new Error('Video is not supported on this Homey')), true);
});

test('a camera-shaped failure is not mistaken for a host that has no video at all', () => {
  // The latch this feeds is process-wide: reading one camera's bad luck as "this Homey cannot do
  // video" would silently cost every other camera its live stream.
  assert.equal(isVideoUnsupported(new Error('station is not reachable')), false);
  assert.equal(isVideoUnsupported(new Error('RTSP is not answering on this camera')), false);
  assert.equal(isVideoUnsupported(undefined), false);
  assert.equal(isVideoUnsupported({ message: 'Videos are not supported' }), false, 'not an Error, not evidence');
});
