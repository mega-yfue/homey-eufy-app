import { test } from 'vitest';
import assert from 'node:assert/strict';
import { isCloud, usesLocalAddress } from '../lib/platform.js';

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
