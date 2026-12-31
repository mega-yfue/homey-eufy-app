import { test } from 'vitest';
import assert from 'node:assert/strict';
import { __ } from './fixtures/english.js';
import { readFileSync } from 'node:fs';
import { deviceIconId, widgetIcon } from '../lib/widget.js';
import vacuum from '../widgets/vacuum/api.js';
import overview from '../widgets/overview/api.js';

const device = (model: unknown, tile: string) => ({ getStore: () => ({ model }), driver: { id: tile } });

test('a device is drawn with its model\'s own artwork, else its tile\'s icon', () => {
  assert.equal(deviceIconId(device('T2351', 'vacuum')), 'model:T2351');
  // A serial in the model field resolves to the model it starts with, as the pairing icon does.
  assert.equal(deviceIconId(device('T2351P0000000001', 'vacuum')), 'model:T2351');
  assert.equal(deviceIconId(device('T9999', 'sensor')), 'tile:sensor');
  assert.equal(deviceIconId(device(undefined, 'lock')), 'tile:lock');
  assert.equal(deviceIconId(device(undefined, 'nonsense')), null);
});

test('an icon id answers its drawing as an SVG data URL', () => {
  const model = widgetIcon('model:T2351');
  assert.equal(model?.id, 'model:T2351');
  assert.equal(
    Buffer.from(model!.svg.replace('data:image/svg+xml;base64,', ''), 'base64').toString('utf8'),
    readFileSync('assets/icons/T2351.svg', 'utf8'),
  );
  const tile = widgetIcon('tile:vacuum');
  assert.match(Buffer.from(tile!.svg.split(',')[1]!, 'base64').toString('utf8'), /<svg/);
});

test('only bundled artwork and the known tiles can be asked for', () => {
  for (const id of ['model:../../app', 'tile:../../app', 'tile:printer', 'model:', 'file:/etc/passwd', '', undefined]) {
    assert.equal(widgetIcon(id), null, String(id));
  }
});

test('a widget\'s state carries the icon id, and its own route answers the drawing', async () => {
  const robot = { ...device('T2351', 'vacuum'), getName: () => 'Robot', hasCapability: () => false };
  const homey = {
    __,
    app: {
      registry: { get: () => robot, devices: new Map([['T8000P0000000001', robot]]) },
      log: () => undefined,
    },
  };
  assert.equal((await vacuum.getState({ homey, query: { sn: 'T8000P0000000001' } }))?.icon, 'model:T2351');
  assert.equal((await overview.getDevices({ homey })).devices[0]?.icon, 'model:T2351');
  assert.equal((await vacuum.getIcon({ query: { id: 'model:T2351' } }))?.id, 'model:T2351');
});
