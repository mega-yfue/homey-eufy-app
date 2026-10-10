import { test } from 'vitest';
import assert from 'node:assert/strict';
import overview from '../widgets/overview/api.js';
import lock from '../widgets/lock/api.js';
import activity from '../widgets/activity/api.js';
import guard from '../widgets/guard/api.js';
import snapshot from '../widgets/snapshot/api.js';
import quickresponse from '../widgets/quickresponse/api.js';
import scenes from '../widgets/scenes/api.js';
import { ActivityLog } from '../lib/activity.js';

interface Fake {
  name: string;
  tile: string;
  online?: boolean;
  capabilities: Record<string, unknown>;
  writable?: boolean;
  described?: boolean;
  written: [string, unknown][];
}

function device(over: Partial<Fake> = {}): Fake {
  return { name: 'Device', tile: 'camera', capabilities: {}, written: [], ...over };
}

/** A `homey` whose registry holds these devices, as the widget handlers see it. */
function homey(devices: Record<string, Fake>, record = new ActivityLog()) {
  const logged: string[] = [];
  const bound = new Map(
    Object.entries(devices).map(([sn, fake]) => [
      sn,
      {
        getName: () => fake.name,
        getAvailable: () => fake.online ?? true,
        hasCapability: (id: string) => id in fake.capabilities,
        getCapabilityValue: (id: string) => fake.capabilities[id],
        canWrite: (id: string) => id in fake.capabilities && Boolean(fake.writable),
        described: fake.described ?? true,
        driver: { id: fake.tile },
        triggerCapabilityListener: async (id: string, value: unknown) => {
          fake.written.push([id, value]);
        },
      },
    ]),
  );
  return {
    homey: {
      app: {
        registry: { devices: bound, get: (sn: string) => bound.get(sn) },
        activity: record,
        log: (...args: unknown[]) => logged.push(args.join(' ')),
      },
    },
    logged,
  };
}

test('the overview puts what needs attention first, then the rest by name', async () => {
  const { homey: h } = homey({
    T8000P0000000001: device({ name: 'Zebra cam' }),
    T8000P0000000002: device({ name: 'Attic', online: false }),
    T8000P0000000003: device({ name: 'Bravo cam', capabilities: { alarm_motion: true, eufy_detect_person: true } }),
    T8000P0000000004: device({ name: 'Alpha', capabilities: { measure_battery: 9.6, alarm_battery: true } }),
    T8000P0000000005: device({ name: 'Base', tile: 'station', capabilities: { homealarm_state: 'armed' } }),
  });
  const { devices } = await overview.getDevices({ homey: h });
  assert.deepEqual(
    devices.map((d) => d.name),
    ['Alpha', 'Attic', 'Bravo cam', 'Base', 'Zebra cam'],
  );
  const [alpha, attic, bravo, base] = devices;
  assert.equal(alpha?.battery, 10);
  assert.equal(alpha?.lowBattery, true);
  assert.equal(attic?.online, false);
  assert.deepEqual(bravo?.alerts, ['alarm_motion', 'eufy_detect_person']);
  assert.equal(base?.mode, 'armed');
  assert.equal(base?.attention, false);
  assert.equal(base?.tile, 'station');
});

test('an alert that is false or missing is not an alert', async () => {
  const { homey: h } = homey({ T8000P0000000001: device({ capabilities: { alarm_motion: false, alarm_contact: null } }) });
  const { devices } = await overview.getDevices({ homey: h });
  assert.deepEqual(devices[0]?.alerts, []);
  assert.equal(devices[0]?.attention, false);
  assert.equal(devices[0]?.battery, null);
  assert.equal(devices[0]?.locked, null);
});

test('the lock widget reads the bolt and writes through the capability listener', async () => {
  const fake = device({ name: 'Front', tile: 'lock', capabilities: { locked: true, measure_battery: 77 }, writable: true });
  const { homey: h, logged } = homey({ T8000P0000000001: fake });
  const state = await lock.getLock({ homey: h, query: { sn: 'T8000P0000000001' } });
  assert.deepEqual(state, { name: 'Front', locked: true, battery: 77, online: true, controllable: true, blocked: null });

  await lock.setLock({ homey: h, body: { sn: 'T8000P0000000001', locked: false } });
  assert.deepEqual(fake.written, [['locked', false]]);
  assert.deepEqual(logged, ['[widget:lock] Front → unlock']);
});

test('the lock widget refuses what it cannot honestly send', async () => {
  const readOnly = device({ tile: 'lock', capabilities: { locked: false }, writable: false });
  const { homey: h } = homey({ T8000P0000000001: readOnly });
  assert.equal((await lock.getLock({ homey: h, query: { sn: 'T8000P0000000001' } }))?.blocked, 'no-verbs');
  await assert.rejects(lock.setLock({ homey: h, body: { sn: 'T8000P0000000001', locked: true } }), /only show its state/);
  await assert.rejects(lock.setLock({ homey: h, body: { sn: 'T8000P0000000001', locked: 'yes' } }), /Unknown lock state/);
  await assert.rejects(lock.setLock({ homey: h, body: { sn: 'T8000P0000000009', locked: true } }), /not paired/);
  assert.deepEqual(readOnly.written, []);
  assert.equal(await lock.getLock({ homey: h, query: { sn: 'T8000P0000000009' } }), null);
});

test('a lock that has not described itself yet says so rather than calling itself verbless', async () => {
  const { homey: h } = homey({ T8000P0000000001: device({ capabilities: { locked: true }, described: false }) });
  assert.equal((await lock.getLock({ homey: h, query: { sn: 'T8000P0000000001' } }))?.blocked, 'not-ready');
});

test('the activity widget shows the current name, honours its filter and caps its rows', async () => {
  const record = new ActivityLog();
  record.record({ sn: 'T8000P0000000001', name: 'Old name', tile: 'camera', kind: 'motion' });
  record.record({ sn: 'T8000P0000000002', name: 'Gone', tile: 'doorbell', kind: 'doorbellPress' });
  const { homey: h } = homey({ T8000P0000000001: device({ name: 'Renamed' }) }, record);

  const all = await activity.getActivity({ homey: h, query: {} });
  assert.deepEqual(all.entries.map((e) => e.name), ['Gone', 'Renamed']);
  assert.equal(typeof all.now, 'number');

  const one = await activity.getActivity({ homey: h, query: { sn: 'T8000P0000000001' } });
  assert.deepEqual(one.entries.map((e) => e.kind), ['motion']);

  const capped = await activity.getActivity({ homey: h, query: { rows: '1' } });
  assert.equal(capped.entries.length, 1);
  const nonsense = await activity.getActivity({ homey: h, query: { rows: 'lots' } });
  assert.equal(nonsense.entries.length, 2);
});

test('the guard widget reports reachability and a sounding alarm beside the mode', async () => {
  const { homey: h } = homey({
    T8000P0000000001: device({ name: 'Base', tile: 'station', online: false, capabilities: { homealarm_state: 'armed', alarm_generic: true } }),
  });
  assert.deepEqual(await guard.getMode({ homey: h, query: { sn: 'T8000P0000000001' } }), {
    name: 'Base',
    mode: 'armed',
    online: false,
    alarm: true,
  });
});

/** A `homey` around one device literal, for the widgets whose device surface goes past {@link Fake}. */
function single(device: Record<string, unknown>, record = new ActivityLog()) {
  const logged: string[] = [];
  return {
    homey: {
      app: {
        registry: { devices: new Map([['T8000P0000000001', device]]), get: (sn: string) => (sn === 'T8000P0000000001' ? device : undefined) },
        activity: record,
        log: (...args: unknown[]) => logged.push(args.join(' ')),
      },
    },
    logged,
  };
}

const SN = 'T8000P0000000001';
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x00, 0xff, 0xd9]);

test('the snapshot widget polls a version and sends the picture only when asked for it', async () => {
  let taken = 0;
  let stillReads = 0;
  const cam = {
    getName: () => 'Drive',
    getAvailable: () => true,
    widgetStillVersion: 'event:5',
    canTakeSnapshot: true,
    widgetStill: async () => {
      stillReads++;
      return { jpeg: JPEG, source: 'event' as const, at: 5 };
    },
    runClientAction: async (method: string) => {
      assert.equal(method, 'snapshot');
      taken++;
    },
  };
  const { homey: h, logged } = single(cam);
  assert.deepEqual(await snapshot.getState({ homey: h, query: { sn: SN } }), {
    name: 'Drive',
    online: true,
    version: 'event:5',
    canSnapshot: true,
  });
  assert.equal(stillReads, 0, 'a poll read the picture');

  const image = await snapshot.getImage({ homey: h, query: { sn: SN } });
  assert.equal(image?.jpeg, `data:image/jpeg;base64,${JPEG.toString('base64')}`);
  assert.equal(image?.source, 'event');
  assert.equal(image?.at, 5);

  await snapshot.takeSnapshot({ homey: h, body: { sn: SN } });
  assert.equal(taken, 1);
  assert.deepEqual(logged, ['[widget:snapshot] Drive → snapshot']);
});

test('a camera that cannot take a still is refused, and one with no picture answers null', async () => {
  const { homey: h } = single({ getName: () => 'Cam', canTakeSnapshot: false, widgetStill: async () => undefined });
  assert.equal(await snapshot.getImage({ homey: h, query: { sn: SN } }), null);
  assert.equal((await snapshot.getState({ homey: h, query: { sn: SN } }))?.canSnapshot, false);
  await assert.rejects(snapshot.takeSnapshot({ homey: h, body: { sn: SN } }), /cannot take a snapshot/);
  await assert.rejects(snapshot.takeSnapshot({ homey: h, body: { sn: 'T8000P0000000009' } }), /not paired/);
});

test('the quick-response widget lists on load, skips the list on a poll, and plays through runRawArg', async () => {
  let fetches = 0;
  const played: unknown[][] = [];
  const bell = {
    getName: () => 'Door',
    quickResponseChoices: async (q: string) => {
      fetches++;
      assert.equal(q, '');
      return [{ id: 7, name: 'Leave it at the door' }];
    },
    runRawArg: async (...args: unknown[]) => {
      played.push(args);
    },
  };
  const record = new ActivityLog();
  record.record({ sn: SN, name: 'Door', tile: 'doorbell', kind: 'doorbellPress' });
  const { homey: h } = single(bell, record);

  const loaded = await quickresponse.getResponses({ homey: h, query: { sn: SN } });
  assert.deepEqual(loaded?.responses, [{ id: 7, name: 'Leave it at the door' }]);
  assert.equal(typeof loaded?.lastRing, 'number');

  const polled = await quickresponse.getResponses({ homey: h, query: { sn: SN, list: '0' } });
  assert.deepEqual(polled?.responses, []);
  assert.equal(fetches, 1, 'a poll asked the doorbell for its list');

  await quickresponse.playResponse({ homey: h, body: { sn: SN, id: 7 } });
  assert.deepEqual(played, [['doorbell', 'playQuickResponse', 7]]);
  await assert.rejects(quickresponse.playResponse({ homey: h, body: { sn: SN, id: 'x' } }), /Unknown quick response/);
});

test('a doorbell that never rang in this process says so', async () => {
  const { homey: h } = single({ getName: () => 'Door', quickResponseChoices: async () => [] });
  assert.equal((await quickresponse.getResponses({ homey: h, query: { sn: SN } }))?.lastRing, null);
});

test('the scenes widget lists the robot\'s scenes beside its status and starts one through runRawArg', async () => {
  let fetches = 0;
  const started: unknown[][] = [];
  const caps: Record<string, unknown> = { vacuumcleaner_state: 'docked', eufy_vacuum_clean_activity: 'docked', measure_battery: 99.5 };
  const bot = {
    getName: () => 'Robot',
    hasCapability: (id: string) => id in caps,
    getCapabilityValue: (id: string) => caps[id],
    sceneChoices: async () => {
      fetches++;
      return [{ id: 2, name: 'Kitchen' }];
    },
    runRawArg: async (...args: unknown[]) => {
      started.push(args);
    },
  };
  const { homey: h, logged } = single(bot);
  assert.deepEqual(await scenes.getScenes({ homey: h, query: { sn: SN } }), {
    name: 'Robot',
    online: true,
    state: 'docked',
    activity: 'docked',
    battery: 100,
    scenes: [{ id: 2, name: 'Kitchen' }],
  });
  await scenes.getScenes({ homey: h, query: { sn: SN, list: '0' } });
  assert.equal(fetches, 1);

  await scenes.startScene({ homey: h, body: { sn: SN, id: '2' } });
  assert.deepEqual(started, [['vacuum_clean', 'startScene', 2]]);
  assert.deepEqual(logged, ['[widget:scenes] Robot → scene 2']);
  await assert.rejects(scenes.startScene({ homey: h, body: { sn: SN, id: 1.5 } }), /Unknown scene/);
  await assert.rejects(scenes.startScene({ homey: h, body: { sn: 'T8000P0000000009', id: 2 } }), /not paired/);
});
