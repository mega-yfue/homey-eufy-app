import { test } from 'vitest';
import assert from 'node:assert/strict';
import { __ } from './fixtures/english.js';
import api from '../widgets/vacuum/api.js';

type Fake = {
  name: string;
  capabilities: Record<string, unknown>;
  writable?: boolean;
  /** Whether the device has described itself to the app yet. Undefined reads as yes. */
  described?: boolean;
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

/** The two arguments a widget handler is called with, around one device — and the app log. */
function homey(fake: Fake | undefined, sn = 'T0000P0000000000') {
  const logged: string[] = [];
  const bound = fake && {
    getName: () => fake.name,
    hasCapability: (id: string) => id in fake.capabilities,
    getCapabilityValue: (id: string) => fake.capabilities[id],
    canWrite: (id: string) => id in fake.capabilities && Boolean(fake.writable),
    described: fake.described ?? true,
    driver: { id: 'vacuum' },
    triggerCapabilityListener: async (id: string, value: unknown) => {
      fake.written.push([id, value]);
    },
  };
  return {
    homey: {
      __,
      app: {
        registry: { get: (asked: string) => (asked === sn ? bound : undefined) },
        log: (...args: unknown[]) => logged.push(args.join(' ')),
      },
    },
    sn,
    logged,
  };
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
  const state = await api.getState({ homey: h, query: { sn } });
  assert.equal(state?.controllable, false);
  assert.equal(state?.blocked, 'no-verbs');
  await assert.rejects(api.setState({ homey: h, body: { sn, state: 'cleaning' } }), /has not reported the clean commands/);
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

test('a widget that can show nothing says why in the app log', async () => {
  // The state a dashboard cannot explain by itself: the buttons are there and refuse to move.
  // Its own name, because the filter below holds a line it has already seen — including one an
  // earlier test in this file logged.
  const { homey: h, sn, logged } = homey(device({ name: 'Mute robot', writable: false }));
  await api.getState({ homey: h, query: { sn } });
  assert.match(logged.join('\n'), /Mute robot reported no clean commands/);
});

test('a dashboard polling forever does not fill the log with the same line', async () => {
  // Four times a minute for as long as the widget is on screen is what this would otherwise cost.
  const { homey: h, sn, logged } = homey(device({ name: 'Held robot', writable: false }));
  await api.getState({ homey: h, query: { sn } });
  await api.getState({ homey: h, query: { sn } });
  await api.getState({ homey: h, query: { sn } });
  assert.equal(logged.length, 1);
});

test('a press is logged as it happens', async () => {
  // Unfiltered, unlike the polls: "did the app even hear the button" is the first question asked of a
  // widget that appears to do nothing.
  const { homey: h, sn, logged } = homey(device());
  await api.setState({ homey: h, body: { sn, state: 'cleaning' } });
  assert.deepEqual(logged, ['[widget:vacuum] Robot → cleaning']);
});

test('a serial nobody is paired to is named in the log', async () => {
  const { homey: h, logged } = homey(device());
  await api.getState({ homey: h, query: { sn: 'T9999P1111111111' } });
  assert.match(logged.join('\n'), /no paired robot for T9999$/m);
});

test('a robot that reported no cleaning state is told apart from one that cannot be commanded', async () => {
  // Both are three grey buttons on a dashboard, and they are not the same problem: one robot never
  // said what it was doing, the other says it and installed no verb to change it.
  const { homey: h, sn } = homey(device({ capabilities: { measure_battery: 80 } }));
  const state = await api.getState({ homey: h, query: { sn } });
  assert.equal(state?.blocked, 'no-state');
  assert.equal(state?.state, null);
});

test('a device that cannot answer the question is not called uncontrollable', async () => {
  // Only `canWrite` decides this, and a device object that does not have it has not said no — it has
  // said nothing. Greying a working robot out on the strength of a missing method is the false
  // negative this whole file exists to keep out.
  const fake = device();
  const { homey: h, sn } = homey(fake);
  void h;
  const bare = {
    getName: () => fake.name,
    driver: { id: 'vacuum' },
    hasCapability: (id: string) => id in fake.capabilities,
    getCapabilityValue: (id: string) => fake.capabilities[id],
  };
  const homeyWithoutCanWrite = { __, app: { registry: { get: () => bare }, log: () => {} } };
  const state = await api.getState({ homey: homeyWithoutCanWrite, query: { sn } });
  assert.equal(state?.blocked, null);
  assert.equal(state?.controllable, true);
});

test('a robot that has not reported in yet is waiting, not incapable', async () => {
  // The window after a restart: Homey still has the capabilities from last time, so the tile looks
  // complete, and NOTHING behind it is wired — the robot's own picker moves and no listener hears it.
  // Telling that apart from a robot with no verbs is the difference between "wait" and "give up".
  const { homey: h, sn, logged } = homey(device({ name: 'Quiet robot', writable: false, described: false }));
  const state = await api.getState({ homey: h, query: { sn } });
  assert.equal(state?.blocked, 'not-ready');
  assert.match(logged.join('\n'), /has not described itself/);
});
