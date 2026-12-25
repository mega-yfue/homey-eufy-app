import { expect, test, vi } from 'vitest';
import { useFfmpeg } from '../lib/ffmpeg.js';

/**
 * The device classes, run for real against a Homey that is only a stand-in.
 *
 * `homey` resolves to the CLI outside a Homey, so the SDK's `Device` is replaced by the handful of
 * methods these paths touch. Everything under test is the app's own: what a device does when a step of
 * its bring-up throws, and what a snapshot does on a host with no decoder.
 */
vi.mock('homey', () => {
  class Device {
    homey: unknown;
    async setAvailable(): Promise<void> {}
    async setUnavailable(): Promise<void> {}
    async unsetWarning(): Promise<void> {}
    getCapabilities(): string[] {
      return [];
    }
    log(): void {}
    error(): void {}
  }
  return { default: { Device, Driver: class {}, App: class {} } };
});

const SN = 'T8000P0000000001';

test('a bring-up that throws does not leave the device refusing every refresh', async () => {
  const { EufyDeviceBase } = await import('../lib/device-base.js');
  const describe = vi.fn(() => {
    throw new Error('the device would not describe itself');
  });
  const eufy = { getDevice: async () => ({ codec: 'camera', describe }), deviceState: () => ({ stationSn: SN }) };
  const device = new EufyDeviceBase() as unknown as { sn: string; homey: unknown; connect(): Promise<void>; refresh(): Promise<void> };
  device.sn = SN;
  device.homey = {
    __: (key: string) => key,
    app: { whenReady: async () => eufy, accountDevices: async () => Promise.reject(new Error('one step failed')) },
  };

  await expect(device.connect()).rejects.toThrow('one step failed');
  expect(describe).not.toHaveBeenCalled();
  // The gate is down again, so the app's 30-second refresh reaches the device rather than returning.
  await device.refresh().catch(() => undefined);
  expect(describe).toHaveBeenCalled();
});

test('a host with no decoder refuses a snapshot each time, without waking the camera or giving up for good', async () => {
  const { EufyCameraDevice } = await import('../lib/camera-device.js');
  const live = vi.fn();
  const device = new EufyCameraDevice() as unknown as Record<string, unknown> & { capture(): Promise<Buffer> };
  device.homey = { __: (key: string) => key };
  device.captureOverRtsp = async () => undefined;
  device.capturePublishing = async () => undefined;
  device.camera = () => ({ live });

  useFfmpeg(undefined);
  try {
    await expect(device.capture()).rejects.toThrow('error.action_unavailable');
    expect(live).not.toHaveBeenCalled();
    expect(device.refused).toBeFalsy();
  } finally {
    useFfmpeg();
  }
});

test('live video that falls back from RTSP to the relay says so in the settings', async () => {
  const { EufyCameraDevice } = await import('../lib/camera-device.js');
  const settings: Record<string, unknown> = { liveVideo: 'local', liveVideoStatus: "Registered: the camera's own RTSP." };
  const device = new EufyCameraDevice() as unknown as Record<string, unknown> & { switchToLocalVideo(): Promise<boolean> };
  device.sn = SN;
  device.homey = {
    videos: { createVideoOther: async () => ({ registerVideoUrlListener: () => undefined }) },
    app: { liveEgress: { publish: async () => 'http://127.0.0.1:1/live' } },
  };
  device.getSettings = () => settings;
  device.getSetting = (key: string) => settings[key];
  device.setSettings = async (next: object) => void Object.assign(settings, next);
  device.getStoreValue = () => undefined;
  device.registerVideo = async () => undefined;
  device.camera = () => ({ live: vi.fn() });

  await expect(device.switchToLocalVideo()).resolves.toBe(true);
  expect(settings.liveVideoStatus).toMatch(/^Registered: relayed through this app/);
});

test('relay only registers the relay and never asks the camera for RTSP', async () => {
  const { EufyCameraDevice } = await import('../lib/camera-device.js');
  const settings: Record<string, unknown> = { liveVideo: 'relay', liveVideoStatus: '' };
  const device = new EufyCameraDevice() as unknown as Record<string, unknown> & { setupVideo(): Promise<void> };
  device.sn = SN;
  device.homey = {
    platform: 'local',
    videos: { createVideoOther: async () => ({ registerVideoUrlListener: () => undefined }) },
    app: { liveEgress: { publish: async () => 'http://127.0.0.1:1/live' } },
  };
  device.getSettings = () => settings;
  device.getSetting = (key: string) => settings[key];
  device.setSettings = async (next: object) => void Object.assign(settings, next);
  device.getStoreValue = () => undefined;
  device.registerVideo = async () => undefined;
  device.setupRtspVideo = vi.fn(async () => true);
  device.camera = () => ({ live: vi.fn() });

  await device.setupVideo();
  expect(device.setupRtspVideo).not.toHaveBeenCalled();
  expect(device.videoPath).toBe('local');
  expect(settings.liveVideoStatus).toBe('Registered: relayed through this app, as chosen.');
});

test('the relay names an H.265 camera by the LAN address, and an H.264 one by loopback', async () => {
  const { EufyCameraDevice } = await import('../lib/camera-device.js');
  const device = new EufyCameraDevice() as unknown as { homey: unknown; playUrl(url: string, demuxer: string): Promise<string> };
  const loopback = 'http://127.0.0.1:4000/live';
  device.homey = { cloud: { getLocalAddress: async () => '192.0.2.10:80' } };
  expect(await device.playUrl(loopback, 'h265')).toBe('http://192.0.2.10:4000/live');
  expect(await device.playUrl(loopback, 'h264')).toBe(loopback);
  device.homey = { cloud: { getLocalAddress: async () => Promise.reject(new Error('no address')) } };
  expect(await device.playUrl(loopback, 'h265')).toBe(loopback);
});

test('a guard mode the house write does not deliver is written to the station alone', async () => {
  const { EufyDeviceBase } = await import('../lib/device-base.js');
  const setProperty = vi.fn(async () => undefined);
  const house = vi.fn();
  const client = { getDevices: async () => [{ sn: SN, houseId: 'house-1' }], setHouseMode: house, setProperty };
  const device = new EufyDeviceBase() as unknown as {
    sn: string;
    homey: unknown;
    driver: { id: string };
    writeHouseMode(id: string, value: unknown): Promise<void>;
  };
  device.sn = SN;
  device.driver = { id: 'station' };
  device.homey = { __: (key: string) => key, setTimeout, clearTimeout, app: { client, readLagMs: 0 } };

  // eufy's cloud refuses the house config (a shared account): 0 is away.
  house.mockRejectedValueOnce(new Error('/app/butler/update_home_config failed (200/290002): Failed to request.'));
  await device.writeHouseMode('eufy_arming_armingmode', '0');
  expect(setProperty).toHaveBeenLastCalledWith(SN, 'armingMode', 0);

  // The house write went through and left this station out.
  house.mockResolvedValueOnce([]);
  await device.writeHouseMode('eufy_arming_armingmode', '1');
  expect(setProperty).toHaveBeenLastCalledWith(SN, 'armingMode', 1);

  // The house write reached this station: nothing more is sent.
  house.mockResolvedValueOnce([{ sn: SN, result: 'answered' }]);
  await device.writeHouseMode('eufy_arming_armingmode', '63');
  expect(setProperty).toHaveBeenCalledTimes(2);

  // Not a house mode (4 is custom2): the station's own write, and the house is not asked.
  await device.writeHouseMode('eufy_arming_armingmode', '4');
  expect(setProperty).toHaveBeenLastCalledWith(SN, 'armingMode', 4);
  expect(house).toHaveBeenCalledTimes(3);

  // A camera never writes the house, so a Flow following the HomeBase's mode cannot set it back.
  device.driver = { id: 'camera' };
  await device.writeHouseMode('eufy_arming_armingmode', '0');
  expect(setProperty).toHaveBeenLastCalledWith(SN, 'armingMode', 0);
  expect(house).toHaveBeenCalledTimes(3);
});

test('the guard mode card fires with the new mode on the capability, even over a held write', async () => {
  const { EufyDeviceBase } = await import('../lib/device-base.js');
  const id = 'eufy_arming_armingmode';
  const held = { mode: '63' };
  const seen: string[] = [];
  let reported = 63;
  const device = Object.assign(new EufyDeviceBase(), {
    sn: SN,
    preparing: false,
    driver: { id: 'station' },
    dev: { getProperties: () => ({ armingMode: { value: reported } }) },
    bindings: new Map([[id, { id, capability: 'arming', property: 'armingMode', read: String }]]),
    syncCapabilities: async () => undefined,
    updateAvailability: async () => undefined,
    hasCapability: (c: string) => c === id,
    getCapabilityValue: () => held.mode,
    setCapabilityValue: async (_: string, value: string) => void (held.mode = value),
    getName: () => 'HomeBase',
    getSetting: () => undefined,
    homey: {
      app: { readLagMs: 600_000 },
      flow: { getDeviceTriggerCard: (card: string) => ({ trigger: async () => void seen.push(`${card} ${held.mode}`) }) },
    },
  }) as unknown as {
    held(id: string, value: unknown, write: () => Promise<void>): Promise<void>;
    onEufyEvent(event: unknown): Promise<void>;
    refresh(): Promise<void>;
  };
  const changed = 'eufy_station_arming_mode_changed';

  // Disarmed is written while the station already is: it is skipped, and nothing confirms the write.
  await device.held(id, '63', async () => undefined);
  reported = 0;
  await device.onEufyEvent({ eventName: 'armingModeChanged', deviceSn: SN });
  expect(held.mode).toBe('0');
  expect(seen.filter((s) => s.startsWith(changed))).toEqual([`${changed} 0`]);

  // A refresh that fails does not cost the event its card.
  device.refresh = async () => Promise.reject(new Error('refresh failed'));
  await device.onEufyEvent({ eventName: 'armingModeChanged', deviceSn: SN });
  expect(seen.filter((s) => s.startsWith(changed))).toHaveLength(2);
});

test('"Stop the alarm" during a "Sound the alarm" still being sent leaves nothing to sound again', async () => {
  const { EufyDeviceBase } = await import('../lib/device-base.js');
  const sent: (() => void)[] = [];
  const siren = { trigger: vi.fn(() => new Promise<void>((done) => sent.push(done))), stop: vi.fn(async () => undefined) };
  const types = { name: 'types', values: [0, 1, 2] };
  const actions = [{ name: 'trigger', args: [types] }, { name: 'stop', args: [{ ...types, optional: true }] }];
  const planned = vi.fn();
  const device = Object.assign(new EufyDeviceBase(), {
    dev: { describe: () => ({ details: [{ capability: 'siren', accessor: 'siren', actions }] }), siren: () => siren },
    homey: { __: (key: string) => key, setTimeout: planned, clearTimeout: () => undefined },
    bounded: (op: Promise<unknown>) => op,
    refresh: async () => undefined,
  }) as unknown as { runAction(c: string, m: string, v?: Record<string, unknown>): Promise<void> };

  const sounding = device.runAction('siren', 'trigger', { types: '0', seconds: 80 });
  await device.runAction('siren', 'stop');
  expect(siren.stop).toHaveBeenCalledWith(0);
  sent.shift()!();
  await sounding;
  expect(planned).not.toHaveBeenCalled();

  // Uninterrupted, the 80 s are still made up by sounding again when the first 30 s end.
  const whole = device.runAction('siren', 'trigger', { types: '0', seconds: 80 });
  sent.shift()!();
  await whole;
  expect(planned).toHaveBeenCalledWith(expect.any(Function), 30_000);
});

test('a camera power default fills an empty tile but never replaces a value Homey holds', async () => {
  const { EufyDeviceBase } = await import('../lib/device-base.js');
  const set = vi.fn(async () => undefined);
  let held: boolean | null = false;
  let reported: { value: boolean } | undefined;
  const device = Object.assign(new EufyDeviceBase(), {
    dev: { getProperty: () => reported },
    hasCapability: () => true,
    getCapabilityValue: () => held,
    setCapabilityValue: set,
    log: () => undefined,
  }) as unknown as { publish(id: string, binding: unknown, raw: unknown): Promise<void> };
  const binding = { id: 'onoff', capability: 'camera', property: 'enabled' };

  await device.publish('onoff', binding, true);
  expect(set).not.toHaveBeenCalled();

  held = null;
  await device.publish('onoff', binding, true);
  expect(set).toHaveBeenCalledTimes(1);

  held = false;
  reported = { value: true };
  await device.publish('onoff', binding, true);
  expect(set).toHaveBeenCalledTimes(2);
});

test('the battery temperature is titled as the battery\'s, once', async () => {
  const { EufyDeviceBase } = await import('../lib/device-base.js');
  let options: Record<string, unknown> | undefined;
  const set = vi.fn(async (_id: string, next: Record<string, unknown>) => void (options = next));
  const device = Object.assign(new EufyDeviceBase(), {
    getCapabilities: () => ['measure_temperature'],
    // Homey throws for a capability that has no options yet.
    getCapabilityOptions: () => {
      if (!options) throw new Error('Invalid Capability');
      return options;
    },
    setCapabilityOptions: set,
  }) as unknown as { titleBatteryTemperature(): Promise<void> };

  await device.titleBatteryTemperature();
  await device.titleBatteryTemperature();
  expect(set).toHaveBeenCalledTimes(1);
  expect(options).toMatchObject({ title: { en: 'Battery temperature' } });
});
