import { test } from 'vitest';
import assert from 'node:assert/strict';
import api from '../widgets/vacuum/api.js';

type Fake = {
  name: string;
  capabilities: Record<string, unknown>;
  writable?: boolean;
  written: [string, unknown][];
};

/** A device the registry could hand back, declared as the widget's own interface sees it. */
function device(over: Partial<Fake> = {}): Fake {
  const fake: Fake = {
    name: 'Robot',
    capabilities: { vacuumcleaner_state: 'cleaning', eufy_vacuum_clean_activity: 'returning', measure_battery: 61.4 },
    writable: true,
    written: [],
    ...over,
  };
  return fake;
}

/** The two arguments a widget handler is called with, around one device. */
function homey(fake: Fake | undefined, sn = 'T0000P0000000000') {
  const bound = fake && {
    getName: () => fake.name,
    hasCapability: (id: string) => id in fake.capabilities,
    getCapabilityValue: (id: string) => fake.capabilities[id],
    bindings: new Map(Object.keys(fake.capabilities).map((id) => [id, { writable: fake.writable }])),
    triggerCapabilityListener: async (id: string, value: unknown) => {
      fake.written.push([id, value]);
    },
  };
  return { homey: { app: { registry: { get: (asked: string) => (asked === sn ? bound : undefined) } } }, sn };
}

test('a serial nobody is paired to answers nothing, not an error', () => {
  // The widget outlives the device it points at: a robot removed from Homey leaves a widget holding a
  // serial. Null is what the page treats as "say nothing"; a throw would paint an error over a
  // dashboard for as long as it is on screen.
  const { homey: h } = homey(device());
  return Promise.all([
    api.getState({ homey: h, query: { sn: 'T0000P9999999999' } }).then((s) => assert.equal(s, null)),
    api.getState({ homey: h, query: {} }).then((s) => assert.equal(s, null)),
  ]);
});

test('the robot’s own activity is reported beside the state Homey can express', async () => {
  const { homey: h, sn } = homey(device());
  const state = await api.getState({ homey: h, query: { sn } });
  // Homey has no `returning`, so `vacuumcleaner_state` still says cleaning while the robot drives
  // home. Both travel: the page shows the activity and lights the button that sent it.
  assert.equal(state?.activity, 'returning');
  assert.equal(state?.state, 'cleaning');
  assert.equal(state?.name, 'Robot');
});

test('the charge is a whole percent', async () => {
  const { homey: h, sn } = homey(device());
  assert.equal((await api.getState({ homey: h, query: { sn } }))?.battery, 61);
});

test('a reading the robot does not have is absent, not zero', async () => {
  // A robot that reported no activity and no charge still gets a widget; `null` is what the page
  // renders as nothing at all, where `0` would claim a flat battery.
  const { homey: h, sn } = homey(device({ capabilities: { vacuumcleaner_state: 'docked' } }));
  const state = await api.getState({ homey: h, query: { sn } });
  assert.equal(state?.activity, null);
  assert.equal(state?.battery, null);
});

test('a robot whose verbs the SDK did not install is a readout, not a control', async () => {
  // `writable` is the SDK's own evidence gate reaching the dashboard: three buttons that answer with
  // an error are worse than three greyed-out ones.
  const fake = device({ writable: false });
  const { homey: h, sn } = homey(fake);
  assert.equal((await api.getState({ homey: h, query: { sn } }))?.controllable, false);
  await assert.rejects(api.setState({ homey: h, body: { sn, state: 'cleaning' } }), /cannot be started/);
  assert.deepEqual(fake.written, []);
});

test('a press goes through the capability listener', async () => {
  // Not `setCapabilityValue`: the listener is the clean verb. Setting the value would move the tile
  // and leave the robot where it was.
  const fake = device();
  const { homey: h, sn } = homey(fake);
  assert.deepEqual(await api.setState({ homey: h, body: { sn, state: 'docked' } }), { ok: true });
  assert.deepEqual(fake.written, [['vacuumcleaner_state', 'docked']]);
});

test('only the three states the widget offers are accepted', async () => {
  const fake = device();
  const { homey: h, sn } = homey(fake);
  for (const state of ['charging', 'spot_cleaning', 'off', '']) {
    await assert.rejects(api.setState({ homey: h, body: { sn, state } }), /Unknown state/);
  }
  assert.deepEqual(fake.written, []);
});
