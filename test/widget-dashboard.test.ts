import { test } from 'vitest';
import assert from 'node:assert/strict';
import overview from '../widgets/overview/api.js';
import lock from '../widgets/lock/api.js';
import activity from '../widgets/activity/api.js';
import guard from '../widgets/guard/api.js';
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
