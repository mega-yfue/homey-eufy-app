import { expect, test, vi } from 'vitest';
import { Device } from '@mega-yfue/eufy-sdk';
import { capabilitiesFor } from '../lib/capability-map.js';
import { offeredActions, valueCapabilitiesForTile } from '../lib/flow.js';
import { tileFor } from '../lib/routing.js';
import { isLapsedVital } from '../lib/smart-sock.js';

// `homey` resolves to the CLI outside a Homey, so the class the device base extends is a stand-in.
vi.mock('homey', () => ({ default: { Device: class {}, Driver: class {}, App: class {} } }));
const { EufyDeviceBase } = await import('../lib/device-base.js');

const NOW = 1_800_000_000_000;
const HEART_RATE = 'eufy_smart_sock_heartrate';

test('the sock has a tile and its base, which reads nothing, does not', () => {
  expect(tileFor({ sn: 'T8340P0000000000', codec: 'care' })).toBe('care');
  expect(tileFor({ sn: 'T8351P0000000000', codec: 'care' })).toBeNull();
});

test('the tile shows the readings with a meaning and none of the raw codes', () => {
  const sock = Device.fromRecord('T8340P0000000000', { model: 'T8340', category: 'eufy_care' });
  sock.bindActions({ model: 'T8340', codec: 'care', channel: 0, paramIds: new Set() }, { dispatch: async () => undefined } as never);
  expect(capabilitiesFor(sock.describe(), 'care').capabilities.sort()).toEqual([
    'alarm_battery',
    'eufy_smart_sock_bloodoxygen',
    HEART_RATE,
    'eufy_smart_sock_lastlivesample',
    'eufy_smart_sock_sleepend',
    'eufy_smart_sock_sleepstart',
    'measure_battery',
    'measure_signal_strength',
  ]);
});

test('a vital sign lapses when it is missing or old, and nothing else does', () => {
  const at = (minutesAgo: number) => NOW / 1000 - minutesAgo * 60;
  expect(isLapsedVital(HEART_RATE, 112, at(1), NOW)).toBe(false);
  expect(isLapsedVital(HEART_RATE, undefined, at(1), NOW)).toBe(true);
  expect(isLapsedVital(HEART_RATE, 112, at(16), NOW)).toBe(true);
  expect(isLapsedVital(HEART_RATE, 112, undefined, NOW)).toBe(true);
  expect(isLapsedVital('measure_battery', undefined, at(16), NOW)).toBe(false);
});

test('a refresh blanks a heart rate the sock no longer reports', async () => {
  const held: Record<string, unknown> = { [HEART_RATE]: 112, measure_battery: 80 };
  const sock = { lastLiveSample: Math.floor(Date.now() / 1000), heartRate: undefined, battery: undefined };
  const binding = (accessor: string) => ({ boundAs: 'smartSock', accessor, property: accessor });
  const device = Object.assign(Object.create(EufyDeviceBase.prototype), {
    dev: { getProperty: () => undefined, smartSock: () => sock },
    bindings: new Map([
      [HEART_RATE, binding('heartRate')],
      ['measure_battery', binding('battery')],
    ]),
    syncCapabilities: async () => undefined,
    seedDrivenPower: async () => undefined,
    updateAvailability: async () => undefined,
    hasCapability: (id: string) => id in held,
    getCapabilityValue: (id: string) => held[id],
    setCapabilityValue: async (id: string, value: unknown) => void (held[id] = value),
  });
  await device.pull();
  expect(held).toEqual({ [HEART_RATE]: null, measure_battery: 80 });
});

test('a standalone siren gets the cards it can act on and not the ones it cannot', () => {
  const actions = offeredActions('sensor').filter((a) => a.capability === 'siren');
  expect(actions.map((a) => [a.method, a.filter])).toEqual([['stop', 'capabilities=alarm_generic']]);
  const values = valueCapabilitiesForTile('sensor').filter((v) => v.capability === 'siren');
  expect(values.map((v) => v.property).sort()).toEqual(['alarmDuration', 'sirenVolume']);
  // The tiles that could already sound an alarm still can.
  for (const tile of ['camera', 'doorbell', 'station'] as const)
    expect(offeredActions(tile).some((a) => a.method === 'trigger')).toBe(true);
});

test('a comparison with no reading behind it fails instead of answering "below"', () => {
  const held: Record<string, unknown> = { [HEART_RATE]: null };
  const device = Object.assign(Object.create(EufyDeviceBase.prototype), {
    homey: { __: (key: string) => key },
    hasCapability: () => true,
    getCapabilityValue: (id: string) => held[id],
  });
  expect(() => device.valueExceeds(HEART_RATE, 100)).toThrow('error.not_ready');
  held[HEART_RATE] = 112;
  expect(device.valueExceeds(HEART_RATE, 100)).toBe(true);
  expect(device.valueExceeds(HEART_RATE, 120)).toBe(false);
});
