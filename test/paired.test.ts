import { test } from 'vitest';
import assert from 'node:assert/strict';
import { pairedSerials } from '../lib/paired.js';

/** A driver holding devices paired with these serials. */
const driver = (id: string, ...serials: (string | undefined | null)[]) => ({
  id,
  getDevices: () => serials.map((sn) => ({ getData: () => (sn === undefined ? {} : { sn }) })),
});

test('a serial paired in ANY driver is known to every driver', () => {
  // The duplicate this exists to stop: Homey gives a pair session no way to add a device to another
  // driver, so the catch-all makes its own. Asking only the asking driver meant a camera paired under
  // Cameras was still offered under All eufy devices — one camera, two Homey devices, two sets of
  // Flows, and nothing on either saying they are the same thing.
  const serials = pairedSerials([driver('camera', 'CAM-1'), driver('device', 'LOCK-9'), driver('lock')]);
  assert.deepEqual([...serials].sort(), ['CAM-1', 'LOCK-9']);
});

test('a driver that throws is reported and costs nothing else', () => {
  // A driver with no devices may never be instantiated. Losing one must not empty the whole answer,
  // because an empty answer re-offers every device the app already has.
  const reported: string[] = [];
  const exploding = {
    id: 'mower',
    getDevices: () => {
      throw new Error('not instantiated');
    },
  };
  const serials = pairedSerials([driver('camera', 'CAM-1'), exploding, driver('lock', 'LOCK-9')], (id) =>
    reported.push(id),
  );
  assert.deepEqual([...serials].sort(), ['CAM-1', 'LOCK-9'], 'one unreadable driver lost the others');
  assert.deepEqual(reported, ['mower']);
});

test('a device with no serial is skipped rather than counted as one', () => {
  // `data.sn` is the identity. A device without one cannot be matched against the account, and an
  // empty string in the set would silently exclude every record whose serial failed to read.
  const serials = pairedSerials([driver('camera', 'CAM-1', undefined, '', null)]);
  assert.deepEqual([...serials], ['CAM-1']);
});

test('no driver at all is an empty answer, not a crash', () => {
  assert.equal(pairedSerials([]).size, 0);
});

test('the same serial in two drivers counts once', () => {
  // The state this fix leaves behind for anyone who already hit the bug: the same camera really is
  // paired twice. The list must still simply omit it.
  const serials = pairedSerials([driver('camera', 'CAM-1'), driver('device', 'CAM-1')]);
  assert.deepEqual([...serials], ['CAM-1']);
});
