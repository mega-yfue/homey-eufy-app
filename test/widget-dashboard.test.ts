import { readFileSync } from 'node:fs';
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { __ } from './fixtures/english.js';
import overview from '../widgets/overview/api.js';
import lock from '../widgets/lock/api.js';
import activity from '../widgets/activity/api.js';
import guard, { GUARD_MODE } from '../widgets/guard/api.js';
import { capabilityOptions, type WidgetHomey } from '../lib/widget.js';
import snapshot from '../widgets/snapshot/api.js';
import quickresponse from '../widgets/quickresponse/api.js';
import scenes from '../widgets/scenes/api.js';
import incidentsApi from '../widgets/incidents/api.js';
import lights from '../widgets/lights/api.js';
import battery from '../widgets/battery/api.js';
import cameras from '../widgets/cameras/api.js';
import sensors from '../widgets/sensors/api.js';
import mower from '../widgets/mower/api.js';
import vacuummap from '../widgets/vacuummap/api.js';
import vacuumsettings from '../widgets/vacuumsettings/api.js';
import type { VacuumMapSnapshot } from '@mega-yfue/eufy-sdk';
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
/** The app's own manifest, so a spec reads the capability options the app actually ships. */
const MANIFEST = JSON.parse(readFileSync('app.json', 'utf8')) as WidgetHomey['manifest'];

function homey(devices: Record<string, Fake>, record = new ActivityLog(), language = 'en') {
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
      __,
      app: {
        registry: { devices: bound, get: (sn: string) => bound.get(sn) },
        activity: record,
        log: (...args: unknown[]) => logged.push(args.join(' ')),
      },
      manifest: MANIFEST,
      i18n: { getLanguage: () => language },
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
    T8000P0000000005: device({ name: 'Base', tile: 'station', capabilities: { [GUARD_MODE]: '0' } }),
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
  assert.equal(base?.mode, 'Away');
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

test('a widget works only the kind of device its picker offers', async () => {
  // The serial comes from the caller, so the lock endpoint must not unlock by way of a camera's serial.
  const cam = device({ capabilities: { locked: true }, writable: true });
  const { homey: h } = homey({ T8000P0000000001: cam });
  assert.equal(await lock.getLock({ homey: h, query: { sn: 'T8000P0000000001' } }), null);
  await assert.rejects(lock.setLock({ homey: h, body: { sn: 'T8000P0000000001', locked: false } }), /not paired/);
  assert.deepEqual(cam.written, []);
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
  const { homey: h } = homey({ T8000P0000000001: device({ tile: 'lock', capabilities: { locked: true }, described: false }) });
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

test('the guard widget reports the station\'s own mode, every mode it has, and a sounding alarm', async () => {
  const { homey: h } = homey({
    T8000P0000000001: device({ name: 'Base', tile: 'station', online: false, capabilities: { [GUARD_MODE]: '63', alarm_generic: true } }),
  });
  const state = await guard.getMode({ homey: h, query: { sn: 'T8000P0000000001' } });
  assert.equal(state?.mode, '63');
  assert.equal(state?.online, false);
  assert.equal(state?.alarm, true);
  assert.equal(state?.controllable, false);
  const keys = state?.modes.map((m) => m.key);
  assert.deepEqual(keys, ['Away', 'Home', 'Schedule', 'Custom 1', 'Custom 2', 'Custom 3', 'Off', 'Geo', 'Disarmed']);
  // The page draws and orders each mode by this key.
  const look = /var LOOK = \{([\s\S]*?)\};/.exec(readFileSync('widgets/guard/public/index.html', 'utf8'))![1]!;
  assert.deepEqual([...look.matchAll(/^ *'?([\w ]+?)'?: \[/gm)].map((m) => m[1]).sort(), [...keys!].sort());
  assert.deepEqual(state?.modes.find((m) => m.id === '63'), { id: '63', key: 'Disarmed', title: 'Disarmed' });
});

test('the guard widget names the modes in this Homey\'s language', async () => {
  const { homey: h } = homey({ T8000P0000000001: device({ tile: 'station', capabilities: { [GUARD_MODE]: '1' } }) }, new ActivityLog(), 'nl');
  const state = await guard.getMode({ homey: h, query: { sn: 'T8000P0000000001' } });
  assert.equal(state?.modes.find((m) => m.id === state.mode)?.title, 'Thuis');
});

test('the guard widget sets any of the station\'s modes through its capability listener, and nothing else', async () => {
  const station = device({ name: 'Base', tile: 'station', capabilities: { [GUARD_MODE]: '0' }, writable: true });
  const { homey: h, logged } = homey({ T8000P0000000001: station });
  await guard.setMode({ homey: h, body: { sn: 'T8000P0000000001', mode: '63' } });
  assert.deepEqual(station.written, [[GUARD_MODE, '63']]);
  assert.deepEqual(logged, ['[widget:guard] Base → mode 63']);
  await assert.rejects(guard.setMode({ homey: h, body: { sn: 'T8000P0000000001', mode: 'armed' } }), /Unknown guard mode/);
  await assert.rejects(guard.setMode({ homey: h, body: { sn: 'T8000P0000000009', mode: '0' } }), /not paired/);

  const unready = device({ tile: 'station', capabilities: { [GUARD_MODE]: '0' }, writable: false });
  const { homey: h2 } = homey({ T8000P0000000001: unready });
  await assert.rejects(guard.setMode({ homey: h2, body: { sn: 'T8000P0000000001', mode: '63' } }), /not reported its guard mode/);
  assert.deepEqual(unready.written, []);
});

test('every guard mode the station has can be shown or hidden in the widget settings', () => {
  const settings = (JSON.parse(readFileSync('widgets/guard/widget.compose.json', 'utf8')) as { settings: { id: string; value?: unknown }[] }).settings;
  const ids = capabilityOptions({ __, app: {}, manifest: MANIFEST }, GUARD_MODE).map((m) => `mode_${m.id}`);
  assert.deepEqual(settings.filter((s) => s.id.startsWith('mode_')).map((s) => s.id).sort(), [...ids].sort());
  const on = settings.filter((s) => s.value === true).map((s) => s.id);
  const byKey = new Map(capabilityOptions({ __, app: {}, manifest: MANIFEST }, GUARD_MODE).map((m) => [`mode_${m.id}`, m.key]));
  assert.deepEqual(on.map((id) => byKey.get(id)).sort(), ['Away', 'Disarmed', 'Home']);
});

/** A `homey` around one device literal, for the widgets whose device surface goes past {@link Fake}. */
function single(device: Record<string, unknown>, record = new ActivityLog()) {
  const logged: string[] = [];
  return {
    homey: {
      __,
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
    getName: () => 'Drive', driver: { id: 'camera' },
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
  const { homey: h } = single({ getName: () => 'Cam', driver: { id: 'camera' }, canTakeSnapshot: false, widgetStill: async () => undefined });
  assert.equal(await snapshot.getImage({ homey: h, query: { sn: SN } }), null);
  assert.equal((await snapshot.getState({ homey: h, query: { sn: SN } }))?.canSnapshot, false);
  await assert.rejects(snapshot.takeSnapshot({ homey: h, body: { sn: SN } }), /cannot take a snapshot/);
  await assert.rejects(snapshot.takeSnapshot({ homey: h, body: { sn: 'T8000P0000000009' } }), /not paired/);
});

test('the quick-response widget lists on load, skips the list on a poll, and plays through runRawArg', async () => {
  let fetches = 0;
  const played: unknown[][] = [];
  const bell = {
    getName: () => 'Door', driver: { id: 'doorbell' },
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
  const { homey: h } = single({ getName: () => 'Door', driver: { id: 'doorbell' }, quickResponseChoices: async () => [] });
  assert.equal((await quickresponse.getResponses({ homey: h, query: { sn: SN } }))?.lastRing, null);
});

test('the scenes widget lists the robot\'s scenes beside its status and starts one through runRawArg', async () => {
  let fetches = 0;
  const started: unknown[][] = [];
  const caps: Record<string, unknown> = { vacuumcleaner_state: 'docked', eufy_vacuum_clean_activity: 'docked', measure_battery: 99.5 };
  const bot = {
    getName: () => 'Robot', driver: { id: 'vacuum' },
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
    icon: 'tile:vacuum',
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

test('the incidents widget shows linked runs by default and every run on request', async () => {
  let now = 0;
  const record = new ActivityLog({ now: () => now });
  record.record({ sn: 'T8000P0000000001', name: 'Drive', tile: 'camera', kind: 'personDetected' });
  now = 30_000;
  record.record({ sn: 'T8000P0000000002', name: 'Old porch name', tile: 'doorbell', kind: 'doorbellPress' });
  now = 1_000_000;
  record.record({ sn: 'T8000P0000000003', name: 'Garden', tile: 'camera', kind: 'petDetection' });
  const { homey: h } = homey({ T8000P0000000002: device({ name: 'Porch' }) }, record);

  const linked = await incidentsApi.getIncidents({ homey: h, query: {} });
  assert.equal(linked.incidents.length, 1);
  assert.deepEqual(linked.incidents[0]?.devices.map((d) => d.name), ['Drive', 'Porch']);

  const all = await incidentsApi.getIncidents({ homey: h, query: { show: 'all' } });
  assert.equal(all.incidents.length, 2);
  // A 1 s gap is not one the widget offers, so the default holds the first two together.
  assert.equal((await incidentsApi.getIncidents({ homey: h, query: { gap: '1' } })).incidents.length, 1);
});

test('the lights widget reads power, brightness and the running effect, and writes each through its path', async () => {
  const caps: Record<string, unknown> = { onoff: true, dim: 0.42, eufy_smart_light_lightcloudeffectid: '10044' };
  const writes: unknown[][] = [];
  const lamp = {
    getName: () => 'Lamp', driver: { id: 'light' },
    hasCapability: (id: string) => id in caps,
    getCapabilityValue: (id: string) => caps[id],
    canWrite: (id: string) => id === 'onoff' || id === 'dim',
    triggerCapabilityListener: async (id: string, value: unknown) => {
      writes.push([id, value]);
    },
    runRawArg: async (...args: unknown[]) => {
      writes.push(args);
    },
  };
  const { homey: h, logged } = single(lamp);
  assert.deepEqual(await lights.getLight({ homey: h, query: { sn: SN } }), {
    name: 'Lamp',
    icon: 'tile:light',
    online: true,
    on: true,
    dim: 42,
    running: '10044',
    canPower: true,
    canDim: true,
    canEffect: true,
  });
  await lights.setPower({ homey: h, body: { sn: SN, on: false } });
  await lights.setDim({ homey: h, body: { sn: SN, dim: 75 } });
  await lights.playEffect({ homey: h, body: { sn: SN, id: '10012' } });
  assert.deepEqual(writes, [['onoff', false], ['dim', 0.75], ['smart_light', 'setEffect', 10012]]);
  assert.equal(logged.length, 3);
  await assert.rejects(lights.setDim({ homey: h, body: { sn: SN, dim: 0 } }), /Unknown brightness/);
  await assert.rejects(lights.setPower({ homey: h, body: { sn: SN, on: 'yes' } }), /Unknown power state/);
  await assert.rejects(lights.playEffect({ homey: h, body: { sn: 'T8000P0000000009', id: 1 } }), /not paired/);
});

test('a light control the device did not install is refused rather than sent', async () => {
  const { homey: h } = single({ getName: () => 'Lamp', driver: { id: 'light' }, canWrite: () => false, triggerCapabilityListener: async () => {} });
  await assert.rejects(lights.setPower({ homey: h, body: { sn: SN, on: true } }), /can only show it/);
});

test('the battery report lists only devices with a charge, emptiest first', async () => {
  const { homey: h } = homey({
    T8000P0000000001: device({ name: 'Full', capabilities: { measure_battery: 98 } }),
    T8000P0000000002: device({ name: 'Mains', capabilities: {} }),
    T8000P0000000003: device({ name: 'Empty', capabilities: { measure_battery: 7.2, alarm_battery: true }, online: false }),
  });
  const { devices } = await battery.getBatteries({ homey: h });
  assert.deepEqual(devices.map((d) => [d.name, d.battery, d.low, d.online]), [['Empty', 7, true, false], ['Full', 98, false, true]]);
});

test('the camera grid shows the cameras asked for, else the most recently active ones', async () => {
  const cam = (name: string, lastDetectionMs?: number, tile = 'camera') => ({
    getName: () => name,
    driver: { id: tile },
    lastDetectionMs,
    widgetStillVersion: `event:${lastDetectionMs ?? 0}`,
    widgetStill: async () => ({ jpeg: JPEG, source: 'event' as const, at: lastDetectionMs }),
  });
  const devices = new Map<string, unknown>([
    ['T8000P0000000001', cam('Old', 10)],
    ['T8000P0000000002', cam('New', 500)],
    ['T8000P0000000003', cam('Bell', 300, 'doorbell')],
    ['T8000P0000000004', cam('Never')],
    ['T8000P0000000005', cam('Middle', 200)],
    ['T8000P0000000006', { getName: () => 'Lock', driver: { id: 'lock' } }],
  ]);
  const h = { __, app: { registry: { devices, get: (sn: string) => devices.get(sn) } } };

  const auto = await cameras.getCameras({ homey: h, query: {} });
  assert.deepEqual(auto.cameras.map((c) => c.name), ['New', 'Bell', 'Middle', 'Old']);

  const asked = await cameras.getCameras({ homey: h, query: { sns: 'T8000P0000000004,T8000P0000000099,T8000P0000000001' } });
  assert.deepEqual(asked.cameras.map((c) => c.name), ['Never', 'Old']);

  const picture = await cameras.getImage({ homey: h, query: { sn: 'T8000P0000000002' } });
  assert.equal(picture?.version, 'event:500');
});

test('the sensors widget lists contact sensors open first, with when each last opened', async () => {
  const record = new ActivityLog();
  record.record({ sn: 'T8000P0000000002', name: 'Back', tile: 'sensor', kind: 'opened' });
  const { homey: h } = homey(
    {
      T8000P0000000001: device({ name: 'Alpha', tile: 'sensor', capabilities: { alarm_contact: false } }),
      T8000P0000000002: device({ name: 'Back', tile: 'sensor', capabilities: { alarm_contact: true, measure_battery: 50 } }),
      T8000P0000000003: device({ name: 'Camera', capabilities: { alarm_motion: true } }),
    },
    record,
  );
  const { sensors: rows } = await sensors.getSensors({ homey: h });
  assert.deepEqual(rows.map((r) => [r.name, r.open, r.battery]), [['Back', true, 50], ['Alpha', false, null]]);
  assert.equal(typeof rows[0]?.lastOpened, 'number');
  assert.equal(rows[1]?.lastOpened, null);
});

test('the mower widget runs the mower\'s own verbs, as a mower has no cleaning state', async () => {
  const ran: unknown[][] = [];
  const { homey: h } = homey({ T8000P0000000001: device({ name: 'Mower', tile: 'mower', capabilities: { measure_battery: 80 } }) });
  Object.assign(h.app.registry.get('T8000P0000000001')!, {
    hasAction: (capability: string) => capability === 'mower',
    runAction: async (...args: unknown[]) => void ran.push(args),
  });
  const state = await mower.getState({ homey: h, query: { sn: 'T8000P0000000001' } });
  assert.equal(state?.controllable, true);
  assert.equal(state?.battery, 80);
  await mower.setState({ homey: h, body: { sn: 'T8000P0000000001', state: 'docked' } });
  assert.deepEqual(ran, [['mower', 'returnToDock', {}]]);
});

test('the map widget polls position and version, and sends the drawn map only when asked', async () => {
  const W = 8;
  const H = 8;
  const cells = Buffer.alloc((W * H) / 4, 0b10101010);
  const snap = {
    mapId: 1,
    plane: {
      frame: 'full',
      mapId: 1,
      name: undefined,
      releases: 2,
      index: 0,
      geometry: { width: W, height: H, resolution: 5, origin: { x: 0, y: 0 }, angle: 0, quality: 'effective', docks: [] },
      cells,
    },
    outline: undefined,
    rooms: undefined,
    zones: undefined,
    description: undefined,
    pose: { x: 20, y: 10, theta: 0 },
  } as unknown as VacuumMapSnapshot;
  const caps: Record<string, unknown> = { vacuumcleaner_state: 'cleaning', measure_battery: 50 };
  const bot = {
    getName: () => 'Robot', driver: { id: 'vacuum' },
    hasCapability: (id: string) => id in caps,
    getCapabilityValue: (id: string) => caps[id],
    robotMap: { snapshot: snap, changedMs: 123 },
    // A kept map from before a restart: the live one wins over it.
    rememberedMap: { map: { cells: '', width: 1, height: 1 }, version: 'old', changedMs: 1 },
  };
  const { homey: h } = single(bot);
  const state = await vacuummap.getState({ homey: h, query: { sn: SN } });
  assert.equal(state?.version, '1:2:::');
  assert.equal(state?.changedMs, 123);
  assert.deepEqual(state?.robot, { x: 4, y: 2, heading: 0, room: null });

  const map = await vacuummap.getMap({ homey: h, query: { sn: SN } });
  assert.deepEqual([map?.width, map?.height, map?.version], [W, H, '1:2:::']);
  // Drawn once per change: a second ask answers the same drawing.
  const again = await vacuummap.getMap({ homey: h, query: { sn: SN } });
  assert.equal(again?.cells, map?.cells);

  // A robot that takes no zone offers none; one that does is sent what the page drew.
  assert.equal(state?.zoneMap, null);
  const corners = [[0, 0], [10, 0], [10, 10], [0, 10]];
  await assert.rejects(vacuummap.cleanZone({ homey: h, body: { sn: SN, mapId: 1, corners } }), /cannot clean a zone/);
  const sent: unknown[] = [];
  const { homey: able } = single({ ...bot, zoneMap: 1, cleanZone: async (...args: unknown[]) => void sent.push(args) });
  assert.equal((await vacuummap.getState({ homey: able, query: { sn: SN } }))?.zoneMap, 1);
  await vacuummap.cleanZone({ homey: able, body: { sn: SN, mapId: 1, corners } });
  assert.deepEqual(sent, [[corners, 1]]);
});

test('a robot with no live map shows the one it kept, without the robot on it, and says nothing in the log', async () => {
  const map = { name: null, width: 2, height: 1, origin: [0, 0], cells: 'AgI=', rooms: [], docks: [], noGoZones: [], noMopZones: [], virtualWalls: [], angle: 0 };
  const kept = single({ getName: () => 'Robot', driver: { id: 'vacuum' }, mapFrameKinds: 0, rememberedMap: { map, version: '6:3:::', changedMs: 42 } });
  const state = await vacuummap.getState({ homey: kept.homey, query: { sn: SN } });
  assert.deepEqual([state?.version, state?.changedMs, state?.robot], ['6:3:::', 42, null]);
  assert.deepEqual(await vacuummap.getMap({ homey: kept.homey, query: { sn: SN } }), { ...map, version: '6:3:::' });
  assert.deepEqual(kept.logged, []);
});

test('a robot that has published no map says so, and says in the log which kind of nothing it is', async () => {
  const silent = single({ getName: () => 'Robot', driver: { id: 'vacuum' }, mapFrameKinds: 0 });
  assert.equal((await vacuummap.getState({ homey: silent.homey, query: { sn: SN } }))?.version, null);
  assert.equal(await vacuummap.getMap({ homey: silent.homey, query: { sn: SN } }), null);
  assert.deepEqual(silent.logged, ['[widget:vacuummap] Robot has sent no map frames since the app started']);
  // A dashboard polls every five seconds; the reason is said once, not on every poll.
  await vacuummap.getState({ homey: silent.homey, query: { sn: SN } });
  assert.equal(silent.logged.length, 1);

  const skipped = single({ getName: () => 'Other robot', driver: { id: 'vacuum' }, mapFrameKinds: 2 });
  await vacuummap.getState({ homey: skipped.homey, query: { sn: SN } });
  assert.deepEqual(skipped.logged, ['[widget:vacuummap] Other robot has sent map frames since the app started, but none became a map to draw']);
});

/** A robot as the cleaning-settings widget sees it, recording every write it receives. */
function cleaningRobot(over: {
  caps?: Record<string, unknown>;
  params?: Record<string, string | undefined>;
  setter?: boolean;
  writable?: boolean;
} = {}) {
  const caps = over.caps ?? { eufy_suction_suction_0_1_2_3: '1', eufy_suction_boostiq: false };
  const params = over.params ?? { cleanType: 'sweepAndMop', cleanExtent: 'normal', mopLevel: 'middle' };
  const writes: unknown[][] = [];
  const robot = {
    getName: () => 'Robot', driver: { id: 'vacuum' },
    getCapabilities: () => Object.keys(caps),
    hasCapability: (id: string) => id in caps,
    getCapabilityValue: (id: string) => caps[id],
    canWrite: (id: string) => id in caps && over.writable !== false,
    hasAction: (capability: string, method: string) => capability === 'vacuum_clean' && method === 'setCleanParam' && over.setter !== false,
    boundField: (_capability: string, field: string) => params[field],
    triggerCapabilityListener: async (id: string, value: unknown) => {
      writes.push(['listener', id, value]);
    },
    runAction: async (capability: string, method: string, values: unknown) => {
      writes.push(['action', capability, method, values]);
    },
  };
  return { robot, writes };
}

function settingsHomey(robot: unknown, language = 'en') {
  const logged: string[] = [];
  return {
    homey: {
      __,
      app: { registry: { get: (sn: string) => (sn === SN ? robot : undefined) }, log: (...a: unknown[]) => logged.push(a.join(' ')) },
      manifest: MANIFEST,
      i18n: { getLanguage: () => language },
    },
    logged,
  };
}

test('the settings widget offers this robot\'s own suction levels and the three cleaning options', async () => {
  const { robot } = cleaningRobot();
  const state = await vacuumsettings.getSettings({ homey: settingsHomey(robot).homey, query: { sn: SN } });
  // Boost IQ is on this robot, and is not a setting the widget offers.
  assert.deepEqual(state?.settings.map((s) => [s.id, s.value]), [
    ['suction', '1'],
    ['cleanType', 'sweepAndMop'],
    ['cleanExtent', 'normal'],
    ['mopLevel', 'middle'],
  ]);
  const suction = state!.settings[0]!;
  // The robot's variant names four levels, so four are offered — not the scale's six.
  assert.deepEqual(suction.options.map((o) => o.title), ['Quiet', 'Standard', 'Turbo', 'Max']);
  const extent = state!.settings.find((s) => s.id === 'cleanExtent')!;
  assert.equal(extent.title, 'Cleaning intensity');
  // Lightest to most thorough, where the card lists the wire's normal, narrow ("Deep"), quick.
  assert.deepEqual(extent.options.map((o) => [o.id, o.title]), [['quick', 'Quick'], ['normal', 'Normal'], ['narrow', 'Deep']]);
});

test('the settings widget names everything in the Homey\'s language, from the manifest', async () => {
  const { robot } = cleaningRobot();
  const state = await vacuumsettings.getSettings({ homey: settingsHomey(robot, 'nl').homey, query: { sn: SN } });
  assert.equal(state?.settings[0]?.title, 'Zuigkracht');
  assert.deepEqual(state?.settings.find((s) => s.id === 'cleanExtent')?.options.map((o) => o.title), ['Snel', 'Normaal', 'Diep']);
});

test('the cleaning options are offered only with the setter installed and all three reported', async () => {
  for (const over of [{ setter: false }, { params: { cleanType: 'sweep', cleanExtent: 'normal', mopLevel: undefined } }]) {
    const { robot } = cleaningRobot(over);
    const state = await vacuumsettings.getSettings({ homey: settingsHomey(robot).homey, query: { sn: SN } });
    assert.deepEqual(state?.settings.map((s) => s.id), ['suction'], JSON.stringify(over));
  }
  const { robot } = cleaningRobot({ caps: {}, setter: false });
  assert.deepEqual((await vacuumsettings.getSettings({ homey: settingsHomey(robot).homey, query: { sn: SN } }))?.settings, []);
});

test('changing one cleaning option restates the other two as the robot reports them', async () => {
  const { robot, writes } = cleaningRobot();
  const { homey: h, logged } = settingsHomey(robot);
  await vacuumsettings.setSetting({ homey: h, body: { sn: SN, id: 'mopLevel', value: 'high' } });
  assert.deepEqual(writes, [['action', 'vacuum_clean', 'setCleanParam', { cleanType: 'sweepAndMop', cleanExtent: 'normal', mopLevel: 'high' }]]);
  assert.deepEqual(logged, ['[widget:vacuumsettings] Robot → mopLevel high']);
});

test('suction goes through the robot\'s own capability listener, and Boost IQ cannot be set here', async () => {
  const { robot, writes } = cleaningRobot();
  const { homey: h } = settingsHomey(robot);
  await vacuumsettings.setSetting({ homey: h, body: { sn: SN, id: 'suction', value: '3' } });
  await assert.rejects(vacuumsettings.setSetting({ homey: h, body: { sn: SN, id: 'boostIq', value: true } }), /does not offer/);
  assert.deepEqual(writes, [['listener', 'eufy_suction_suction_0_1_2_3', '3']]);
});

test('the settings widget refuses a value or a setting the robot does not offer', async () => {
  const { robot, writes } = cleaningRobot();
  const { homey: h } = settingsHomey(robot);
  // Level 5 (MaxPro) is on the scale, not on this robot's menu.
  await assert.rejects(vacuumsettings.setSetting({ homey: h, body: { sn: SN, id: 'suction', value: '5' } }), /Unknown value/);
  await assert.rejects(vacuumsettings.setSetting({ homey: h, body: { sn: SN, id: 'cleanType', value: 'vacuum' } }), /Unknown value/);
  await assert.rejects(vacuumsettings.setSetting({ homey: h, body: { sn: SN, id: 'volume', value: 1 } }), /does not offer/);
  await assert.rejects(vacuumsettings.setSetting({ homey: h, body: { sn: 'T8000P0000000009', id: 'suction', value: '1' } }), /not paired/);

  const locked = cleaningRobot({ writable: false });
  await assert.rejects(
    vacuumsettings.setSetting({ homey: settingsHomey(locked.robot).homey, body: { sn: SN, id: 'suction', value: '1' } }),
    /does not offer/,
  );
  assert.deepEqual([...writes, ...locked.writes], []);
});

test('the start/stop button is the vacuum widget\'s own Clean and Pause press, offered only where it can land', async () => {
  const caps = { eufy_suction_suction_0_1_2_3: '1', vacuumcleaner_state: 'docked', eufy_vacuum_clean_activity: 'docked' };
  const { robot, writes } = cleaningRobot({ caps });
  const { homey: h, logged } = settingsHomey(robot);
  assert.deepEqual((await vacuumsettings.getSettings({ homey: h, query: { sn: SN } }))?.start, { available: true, cleaning: false });

  await vacuumsettings.startCleaning({ homey: h, body: { sn: SN } });
  assert.deepEqual(writes, [['listener', 'vacuumcleaner_state', 'cleaning']]);
  assert.deepEqual(logged, ['[widget:vacuum] Robot → cleaning']);

  const busy = cleaningRobot({ caps: { ...caps, eufy_vacuum_clean_activity: 'cleaning' } });
  assert.deepEqual((await vacuumsettings.getSettings({ homey: settingsHomey(busy.robot).homey, query: { sn: SN } }))?.start, {
    available: true,
    cleaning: true,
  });
  await vacuumsettings.stopCleaning({ homey: settingsHomey(busy.robot).homey, body: { sn: SN } });
  assert.deepEqual(busy.writes, [['listener', 'vacuumcleaner_state', 'stopped']]);

  // A robot with no cleaning state has nothing to start, and is refused rather than sent a guess.
  const stateless = cleaningRobot();
  const { homey: h2 } = settingsHomey(stateless.robot);
  assert.equal((await vacuumsettings.getSettings({ homey: h2, query: { sn: SN } }))?.start.available, false);
  await assert.rejects(vacuumsettings.startCleaning({ homey: h2, body: { sn: SN } }), /only show its state/);
  await assert.rejects(vacuumsettings.stopCleaning({ homey: h2, body: { sn: SN } }), /only show its state/);
  assert.deepEqual(stateless.writes, []);
});
