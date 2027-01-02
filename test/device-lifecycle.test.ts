import { createServer, type AddressInfo } from 'node:net';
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

test('a device that could not be resolved at start-up is retried by the refresh, backing off', async () => {
  const { EufyDeviceBase } = await import('../lib/device-base.js');
  vi.useFakeTimers();
  try {
    let online = false;
    const getDevice = vi.fn(async () => {
      if (!online) throw new Error('device not found (have: )');
      return { codec: 'camera' };
    });
    const eufy = { getDevice, deviceState: () => ({ stationSn: SN }) };
    const device = new EufyDeviceBase() as unknown as Record<string, unknown> & { connect(): Promise<void>; refresh(): Promise<void> };
    const setAvailable = vi.fn(async () => undefined);
    const step = async () => undefined;
    Object.assign(device, {
      sn: SN,
      setAvailable,
      homey: {
        __: (key: string) => key,
        app: { client: eufy, readLagMs: 600_000, whenReady: async () => eufy, accountDevices: async () => [] },
      },
      adoptPreferences: step,
      publishIdentity: step,
      reconcileCapabilities: step,
      settleCapabilities: step,
      resetDetections: step,
      pull: step,
    });
    const tick = async (ms: number) => {
      await vi.advanceTimersByTimeAsync(ms);
      await device.refresh();
      await vi.advanceTimersByTimeAsync(0);
    };

    await device.connect();
    await tick(30_000);
    expect(getDevice).toHaveBeenCalledTimes(2);
    await tick(30_000);
    expect(getDevice, 'not on every tick').toHaveBeenCalledTimes(2);
    await tick(30_000);
    expect(getDevice).toHaveBeenCalledTimes(3);
    expect(setAvailable).not.toHaveBeenCalled();

    online = true;
    await tick(120_000);
    expect(setAvailable).toHaveBeenCalledTimes(1);
    await tick(600_000);
    expect(getDevice, 'a device that is up is left alone').toHaveBeenCalledTimes(4);
  } finally {
    vi.useRealTimers();
  }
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
  let view: (() => Promise<unknown>) | undefined;
  device.sn = SN;
  device.dev = { model: 'T8000' };
  device.playUrl = async (url: string) => url;
  device.log = vi.fn();
  device.homey = {
    platform: 'local',
    videos: { createVideoOther: async () => ({ registerVideoUrlListener: (l: typeof view) => void (view = l) }) },
    app: {
      liveEgress: { publish: async () => 'http://127.0.0.1:1/live' },
      client: { deviceState: () => ({ stationSn: 'T8001P0000000000' }) },
    },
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

  await view?.();
  expect(device.log).toHaveBeenCalledWith('live: relayed through this app (T8000, behind a T8001)');
});

test('a camera whose RTSP only answers 404 moves to P2P, and stays there after a restart', async () => {
  const { EufyCameraDevice } = await import('../lib/camera-device.js');
  const settings: Record<string, unknown> = { liveVideo: 'local', liveVideoStatus: '', rtspUrl: '' };
  const store: Record<string, unknown> = {};
  const homey = {
    platform: 'local',
    manifest: { version: '1.0.0' },
    setTimeout,
    clearTimeout,
    videos: { createVideoOther: async () => ({ registerVideoUrlListener: () => undefined }) },
    app: { liveEgress: { publish: async () => 'http://127.0.0.1:1/live' } },
  };
  const start = () => {
    const device = new EufyCameraDevice() as unknown as Record<string, unknown> & {
      setupVideo(): Promise<void>;
      publicationFor(rtsp: object): Promise<{ opts: { onNotServed(): void } }>;
      capturePublishing(): Promise<Buffer | undefined>;
      onSettings(change: { changedKeys: string[] }): Promise<void>;
    };
    Object.assign(device, {
      sn: SN,
      homey,
      getSettings: () => settings,
      getSetting: (key: string) => settings[key],
      setSettings: async (next: object) => void Object.assign(settings, next),
      getStoreValue: (key: string) => store[key],
      setStoreValue: async (key: string, value: unknown) => void (store[key] = value),
      unsetStoreValue: async (key: string) => void delete store[key],
      registerVideo: async () => undefined,
      closeStream: async () => undefined,
      setupRtspVideo: vi.fn(async () => Boolean((device.videoPath = 'rtsp'))),
      camera: () => ({ live: vi.fn() }),
    });
    return device;
  };

  const first = start();
  await first.setupVideo();
  const { opts } = await first.publicationFor({});
  settings.rtspUrl = 'rtsp://u:p@10.0.0.5/live0';
  opts.onNotServed();
  expect(store, 'a camera that served before is not written off').toEqual({});
  settings.rtspUrl = '';
  opts.onNotServed();
  await vi.waitFor(() => expect(first.videoPath).toBe('local'));

  const restarted = start();
  await restarted.setupVideo();
  expect(restarted.setupRtspVideo).not.toHaveBeenCalled();
  expect(restarted.videoPath).toBe('local');
  const url = vi.fn();
  restarted.publication = { url };
  expect(await restarted.capturePublishing()).toBeUndefined();
  expect(url).not.toHaveBeenCalled();

  restarted.reworkVideo = async () => undefined;
  await restarted.onSettings({ changedKeys: ['liveVideo'] });
  const retried = start();
  await retried.setupVideo();
  expect(retried.setupRtspVideo).toHaveBeenCalled();
});

test('a camera whose RTSP never answers is remembered, unless that may be temporary', async () => {
  const { EufyCameraDevice } = await import('../lib/camera-device.js');
  const view = async (over: { available?: boolean; refused?: boolean; rtspUrl?: string; choice?: string } = {}) => {
    const settings: Record<string, unknown> = { liveVideo: over.choice ?? 'local', liveVideoStatus: '', rtspUrl: over.rtspUrl ?? '' };
    const store: Record<string, unknown> = {};
    let listener: (() => Promise<unknown>) | undefined;
    const videos = {
      createVideoOther: async () => ({ registerVideoUrlListener: (fn: () => Promise<unknown>) => void (listener ??= fn) }),
    };
    const device = new EufyCameraDevice() as unknown as Record<string, unknown> & {
      setupRtspVideo(videos: object): Promise<boolean>;
    };
    Object.assign(device, {
      sn: SN,
      homey: {
        manifest: { version: '1.0.0' },
        __: (key: string) => key,
        videos,
        app: { liveEgress: { publish: async () => 'http://127.0.0.1:1/live' } },
      },
      getSettings: () => settings,
      getSetting: (key: string) => settings[key],
      setSettings: async (next: object) => void Object.assign(settings, next),
      getStoreValue: (key: string) => store[key],
      setStoreValue: async (key: string, value: unknown) => void (store[key] = value),
      getAvailable: () => over.available ?? true,
      hasCapability: () => false,
      registerVideo: async () => undefined,
      closeStream: async () => undefined,
      rtsp: () => ({}),
      publicationFor: async () => ({
        url: async () => undefined,
        release: async () => undefined,
        accountRefused: over.refused ?? false,
      }),
      camera: () => ({ live: vi.fn() }),
    });
    await device.setupRtspVideo(videos);
    await expect(listener!()).rejects.toThrow(over.refused ? 'error.rtsp_refused' : 'error.unreachable');
    return store.rtspNotServed;
  };

  expect(await view()).toBe('1.0.0');
  expect(await view({ available: false }), 'an unreachable camera').toBeUndefined();
  expect(await view({ refused: true }), 'a refused account').toBeUndefined();
  expect(await view({ rtspUrl: 'rtsp://u:p@10.0.0.5/live0' }), 'served before').toBeUndefined();
  expect(await view({ choice: 'rtsp' }), 'RTSP only').toBeUndefined();
});

test('an RTSP camera that turns out to send H.265 is registered again as H.265, now and after a restart', async () => {
  const { EufyCameraDevice } = await import('../lib/camera-device.js');
  const store: Record<string, unknown> = {};
  const demuxers: unknown[] = [];
  const listeners: unknown[] = [];
  const videos = {
    createVideoOther: async (options: { demuxer: string }) => {
      demuxers.push(options.demuxer);
      return { registerVideoUrlListener: (fn: unknown) => void listeners.push(fn) };
    },
    unregisterVideo: vi.fn(async () => undefined),
  };
  const start = () =>
    Object.assign(new EufyCameraDevice(), {
      sn: SN,
      homey: { videos },
      getStoreValue: (key: string) => store[key],
      setStoreValue: async (key: string, value: unknown) => void (store[key] = value),
      registerVideo: async () => undefined,
      rtsp: () => ({}),
      publicationFor: async () => ({}),
    }) as unknown as { setupRtspVideo(videos: object): Promise<boolean>; matchDemuxer(codec: string): Promise<void> };
  const first = start();
  await first.setupRtspVideo(videos);
  await first.matchDemuxer('h264');
  await first.matchDemuxer('h265');
  expect(demuxers).toEqual(['h264', 'h265']);
  expect(listeners[1]).toBe(listeners[0]);
  expect(videos.unregisterVideo).toHaveBeenCalledTimes(1);
  await start().setupRtspVideo(videos);
  expect(demuxers).toEqual(['h264', 'h265', 'h265']);
});

test('the codec of the relay and that of RTSP are remembered apart', async () => {
  const { EufyCameraDevice } = await import('../lib/camera-device.js');
  const store: Record<string, unknown> = {};
  const demuxers: unknown[] = [];
  const videos = {
    createVideoOther: async (options: { demuxer: string }) => {
      demuxers.push(options.demuxer);
      return { registerVideoUrlListener: () => undefined };
    },
  };
  const start = () =>
    Object.assign(new EufyCameraDevice(), {
      sn: SN,
      homey: { videos, app: { liveEgress: { publish: async () => 'http://127.0.0.1:1/live' } } },
      getSettings: () => ({}),
      getSetting: () => 'local',
      getStoreValue: (key: string) => store[key],
      setStoreValue: async (key: string, value: unknown) => void (store[key] = value),
      registerVideo: async () => undefined,
      rtsp: () => ({}),
      publicationFor: async () => ({}),
      camera: () => ({ live: vi.fn() }),
    }) as unknown as {
      setupRtspVideo(videos: object): Promise<boolean>;
      setupLocalVideo(videos: object): Promise<boolean>;
      matchDemuxer(codec: string): Promise<void>;
    };
  const relay = start();
  await relay.setupLocalVideo(videos);
  await relay.matchDemuxer('h264');
  const rtsp = start();
  await rtsp.setupRtspVideo(videos);
  await rtsp.matchDemuxer('h265');
  await start().setupLocalVideo(videos);
  await start().setupRtspVideo(videos);
  expect(demuxers).toEqual(['h265', 'h264', 'h264', 'h265', 'h264', 'h265']);

  for (const key of Object.keys(store)) delete store[key];
  store.liveCodec = 'h265';
  await start().setupRtspVideo(videos);
  expect(demuxers.at(-1), 'an update keeps the codec 0.31.0 stored').toBe('h265');
});

test('a snapshot does not wait for an RTSP stream past the time P2P needs', async () => {
  const { EufyCameraDevice } = await import('../lib/camera-device.js');
  const device = new EufyCameraDevice() as unknown as Record<string, unknown> & { capturePublishing(): Promise<unknown> };
  const waits: number[] = [];
  device.homey = {
    setTimeout: (fn: () => void, ms: number) => (waits.push(ms), setTimeout(fn, 0)),
    clearTimeout,
  };
  device.getStoreValue = () => null;
  device.getSettings = () => ({});
  device.publication = { url: () => new Promise(() => undefined) };
  useFfmpeg('/bin/ffmpeg');
  try {
    expect(await device.capturePublishing()).toBeUndefined();
  } finally {
    useFfmpeg();
  }
  expect(waits).toEqual([4_000]);
});

test('a viewer gets the LAN address where that reaches this app, and loopback otherwise', async () => {
  const { EufyCameraDevice } = await import('../lib/camera-device.js');
  const device = new EufyCameraDevice() as unknown as { homey: unknown; playUrl(url: string): Promise<string> };
  // Listens on one address only: `localhost` stands in for the LAN name, 127.0.0.2 for one that is not reachable.
  const server = createServer((socket) => socket.destroy());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const loopback = `http://127.0.0.1:${port}/live`;
  const at = (getLocalAddress: () => Promise<string>): Promise<string> => {
    device.homey = { cloud: { getLocalAddress } };
    return device.playUrl(loopback);
  };
  try {
    expect(await at(async () => 'localhost:80')).toBe(`http://localhost:${port}/live`);
    expect(await at(async () => '127.0.0.2:80')).toBe(loopback);
    expect(await at(async () => Promise.reject(new Error('no address')))).toBe(loopback);
  } finally {
    server.close();
  }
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

test('the guard mode card fires once per change, with the new mode on the capability, however it arrives', async () => {
  const { EufyDeviceBase } = await import('../lib/device-base.js');
  const id = 'eufy_arming_armingmode';
  const slow = 'eufy_slow';
  let mode = '63';
  let reported = 63;
  let duringSlowWrite = async (): Promise<void> => undefined;
  const seen: string[] = [];
  const card = 'eufy_station_arming_mode_changed';
  const changes = () => seen.splice(0).filter((s) => s.startsWith(card));
  const house = vi.fn(async () => [{ sn: SN, result: 'skipped' }]);
  const client = { getDevices: async () => [{ sn: SN, houseId: 'house-1' }], setHouseMode: house };
  const device = Object.assign(new EufyDeviceBase(), {
    sn: SN,
    preparing: false,
    connectedTo: client,
    driver: { id: 'station' },
    dev: { getProperty: (name: string) => ({ value: name === 'armingMode' ? reported : 1 }) },
    bindings: new Map([
      [slow, { id: slow, capability: 'x', property: 'slow' }],
      [id, { id, capability: 'arming', property: 'armingMode', read: String }],
    ]),
    syncCapabilities: async () => undefined,
    updateAvailability: async () => undefined,
    hasCapability: () => true,
    getCapabilityValue: (c: string) => (c === id ? mode : null),
    setCapabilityValue: async (c: string, value: string) => {
      if (c === slow) await duringSlowWrite();
      else mode = value;
    },
    getName: () => 'HomeBase',
    getSetting: () => undefined,
    homey: {
      __: (key: string) => key,
      setTimeout,
      clearTimeout,
      app: { readLagMs: 600_000, client },
      flow: { getDeviceTriggerCard: (c: string) => ({ trigger: async () => void seen.push(`${c} ${mode}`) }) },
    },
  }) as unknown as {
    writeHouseMode(id: string, value: unknown): Promise<void>;
    onEufyEvent(event: unknown): Promise<void>;
    onEufyState(): Promise<void>;
    refresh(): Promise<void>;
  };
  const event = { eventName: 'armingModeChanged', deviceSn: SN };

  // Disarmed is written while the station already is, so it is skipped; then the keypad sets away.
  await device.writeHouseMode(id, '63');
  expect(house).toHaveBeenCalled();
  reported = 0;
  await device.onEufyEvent(event);
  expect(changes()).toEqual([`${card} 0`]);

  // A change the SDK reports as state alone, with no event; the refresh after it adds nothing.
  reported = 1;
  await device.onEufyState();
  expect(changes()).toEqual([`${card} 1`]);
  await device.refresh();
  expect(changes()).toEqual([]);

  // A keypad change that lands while a slower refresh is part-way is not put back by that refresh.
  duringSlowWrite = async () => {
    duringSlowWrite = async () => undefined;
    reported = 0;
    await device.onEufyEvent(event);
  };
  await device.refresh();
  expect(mode).toBe('0');
  expect(changes()).toEqual([`${card} 0`]);
});

test('a refresh that fails does not cost an event its card', async () => {
  const { EufyDeviceBase } = await import('../lib/device-base.js');
  const trigger = vi.fn(async () => undefined);
  const device = Object.assign(new EufyDeviceBase(), {
    sn: SN,
    driver: { id: 'station' },
    hasCapability: () => false,
    getName: () => 'HomeBase',
    getSetting: () => undefined,
    refresh: async () => Promise.reject(new Error('refresh failed')),
    homey: { app: {}, flow: { getDeviceTriggerCard: () => ({ trigger }) } },
  }) as unknown as { onEufyEvent(event: unknown): Promise<void> };
  await device.onEufyEvent({ eventName: 'alarm', phase: 'triggered', deviceSn: SN });
  expect(trigger).toHaveBeenCalled();
});

test('a guard mode change ends an alarm nothing reported stopped, once', async () => {
  const { EufyDeviceBase } = await import('../lib/device-base.js');
  const { triggerIdFor } = await import('../lib/flow.js');
  const fired: string[] = [];
  const device = Object.assign(new EufyDeviceBase(), {
    sn: SN,
    driver: { id: 'station' },
    hasCapability: () => false,
    getName: () => 'HomeBase',
    getSetting: () => undefined,
    refresh: async () => undefined,
    homey: { app: {}, flow: { getDeviceTriggerCard: (id: string) => ({ trigger: async () => void fired.push(id) }) } },
  }) as unknown as { onEufyEvent(event: unknown): Promise<void> };
  const off = triggerIdFor('station', 'alarmOff');
  const offs = (): number => fired.filter((id) => id === off).length;

  await device.onEufyEvent({ eventName: 'armingModeChanged', deviceSn: SN });
  expect(offs()).toBe(0);
  await device.onEufyEvent({ eventName: 'alarm', phase: 'triggered', deviceSn: SN });
  await device.onEufyEvent({ eventName: 'armingModeChanged', deviceSn: SN });
  await device.onEufyEvent({ eventName: 'armingModeChanged', deviceSn: SN });
  expect(offs()).toBe(1);
  await device.onEufyEvent({ eventName: 'alarm', phase: 'triggered', deviceSn: SN });
  await device.onEufyEvent({ eventName: 'alarm', phase: 'stopped', deviceSn: SN });
  await device.onEufyEvent({ eventName: 'armingModeChanged', deviceSn: SN });
  expect(offs()).toBe(2);
});

test('the passcode pickers offer what the lock lists, asked once while it is fresh', async () => {
  const { EufyDeviceBase } = await import('../lib/device-base.js');
  const listPasscodes = vi.fn(async () => [{ shortUserId: '0001', passwordId: '0002', name: 'Cleaner', when: { once: true } }]);
  const device = Object.assign(new EufyDeviceBase(), {
    homey: { __: (key: string) => key, setTimeout, clearTimeout },
    dev: { lock: () => ({ listPasscodes }), describe: () => ({ details: [{ capability: 'lock', accessor: 'lock' }] }) },
    refresh: async () => undefined,
    log: () => undefined,
    getStoreValue: () => [{ id: '000C', name: 'Guest', shortUserId: '0007' }],
  }) as unknown as InstanceType<typeof EufyDeviceBase>;

  expect(await device.passcodeChoices('')).toEqual([{ id: '0002', name: 'Cleaner', shortUserId: '0001' }]);
  expect(await device.passcodeChoices('gue')).toEqual([]);
  expect(listPasscodes).toHaveBeenCalledTimes(1);
});

test('"Stop the alarm" during a "Sound the alarm" still being sent leaves nothing to sound again', async () => {
  const { EufyDeviceBase } = await import('../lib/device-base.js');
  const sent: (() => void)[] = [];
  const siren = { trigger: vi.fn(() => new Promise<void>((done) => sent.push(done))), stop: vi.fn(async () => undefined) };
  const types = { name: 'types', values: [0, 1, 2] };
  const actions = [{ name: 'trigger', args: [types] }, { name: 'stop', args: [{ ...types, optional: true }] }];
  const planned = vi.fn();
  const device = Object.assign(new EufyDeviceBase(), {
    driver: { id: 'camera' },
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

  // A HomeBase's card carries only the seconds: its own siren is what sounds.
  Object.assign(device, { driver: { id: 'station' } });
  types.values = [0, 1, 2, 3];
  const hub = device.runAction('siren', 'trigger', { seconds: 60 });
  expect(siren.trigger).toHaveBeenLastCalledWith(3);
  sent.shift()!();
  await hub;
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

test('a passcode card keeps what it added by name, and logs no code', async () => {
  const { EufyDeviceBase } = await import('../lib/device-base.js');
  const { offeredActions } = await import('../lib/flow.js');
  const card = (method: string) => offeredActions('lock').find((a) => a.method === method)!;
  const store: Record<string, unknown> = {};
  const logged: unknown[] = [];
  const addPasscode = vi.fn(async () => ({ shortUserId: '0007', passwordId: '000C' }));
  const deleteUser = vi.fn(async () => undefined);
  const device = Object.assign(new EufyDeviceBase(), {
    homey: { __: (key: string) => key, setTimeout, clearTimeout },
    dev: { lock: () => ({ addPasscode, deleteUser }), describe: () => ({ details: [{ capability: 'lock', accessor: 'lock' }] }) },
    refresh: async () => undefined,
    log: (...line: unknown[]) => void logged.push(...line),
    getStoreValue: (key: string) => store[key] ?? null,
    setStoreValue: async (key: string, value: unknown) => void (store[key] = value),
  }) as unknown as InstanceType<typeof EufyDeviceBase>;

  await device.runArguments(card('addPasscode'), { name: 'Guest', code: '13572468', when: 'once' });
  expect(addPasscode).toHaveBeenCalledWith('Guest', '13572468', { once: true });
  const [row] = await device.passcodeChoices('gue');
  expect(row).toEqual({ id: '000C', name: 'Guest', shortUserId: '0007' });
  expect(JSON.stringify([logged, store])).not.toContain('13572468');

  await expect(device.runArguments(card('deleteUser'), {})).rejects.toThrow('error.nothing_picked');
  await device.runArguments(card('deleteUser'), { passcode: row });
  expect(deleteUser).toHaveBeenCalledWith('0007');
  expect(await device.passcodeChoices('')).toEqual([]);
});

test('a HomeBase that reports its storage gets the figures and the drive alarm, and one that does not is left alone', async () => {
  const { default: Station } = await import('../drivers/station/device.js');
  const run = async (readStationStorage: () => Promise<unknown>, model = 'T8030') => {
    const values: Record<string, unknown> = {};
    const station = Object.assign(new Station(), {
      sn: SN,
      dev: { model },
      homey: { app: { client: { readStationStorage } } },
      hasCapability: (id: string) => id in values,
      addCapability: async (id: string) => void (values[id] = null),
      setCapabilityOptions: async () => undefined,
      setCapabilityValue: async (id: string, value: unknown) => void (values[id] = value),
    }) as unknown as { checkDrive(): Promise<void> };
    await station.checkDrive();
    return values;
  };
  expect(await run(async () => ({ driveStatus: 7 }))).toEqual({ alarm_problem: true });
  expect(await run(async () => ({ driveStatus: 0 }))).toEqual({});
  expect(await run(async () => Promise.reject(new Error('no answer')))).toEqual({});
  // The figures eufy's own screen showed for these reports: 1.11 GB free of 16.00, and 96.94 free of 931.51.
  const internal = { sizeMB: 16000, videoSizeMB: 10535, videoUsedMB: 9422, health: 0 };
  expect(await run(async () => ({ driveStatus: 0, internal }))).toEqual({
    eufy_storage_storagetotal: 16, eufy_storage_storageused: 14.887, eufy_storage_storagefree: 1.113,
  });
  const drive = { sizeMiB: 953869, videoSizeMiB: 899752, videoUsedMiB: 800489, health: 0, type: 1 };
  expect(await run(async () => ({ driveStatus: 1, internal, drive }))).toEqual({
    alarm_problem: false,
    eufy_storage_storagetotal: expect.closeTo(931.51, 2),
    eufy_storage_storageused: expect.closeTo(834.58, 2),
    eufy_storage_storagefree: expect.closeTo(96.94, 2),
  });
  const asked = vi.fn(async () => ({ driveStatus: 7 }));
  expect(await run(asked, 'T8010')).toEqual({});
  expect(asked).not.toHaveBeenCalled();
});

test('signing in again does not withdraw a publication this run turned on', async () => {
  const { EufyCameraDevice } = await import('../lib/camera-device.js');
  const run = async (ownedAtStart: boolean) => {
    const store: Record<string, unknown> = { rtspOwned: ownedAtStart };
    const reclaim = vi.fn(async () => undefined);
    const device = Object.assign(new EufyCameraDevice(), {
      getStoreValue: (key: string) => store[key],
      rtsp: () => ({}),
      publicationFor: async () => ({ reclaim }),
    }) as unknown as { reclaimPublication(): Promise<void> };
    await device.reclaimPublication();
    store.rtspOwned = true; // a viewer opened the camera
    await device.reclaimPublication();
    return reclaim.mock.calls.length;
  };
  expect(await run(false)).toBe(0);
  expect(await run(true)).toBe(1);
});

/** A camera with somebody watching, whose station ends the stream when its publication is withdrawn. */
async function watchedCamera() {
  const { EufyCameraDevice } = await import('../lib/camera-device.js');
  const device = new EufyCameraDevice() as unknown as Record<string, unknown> & {
    reworkVideo(): Promise<void>;
    streamEnded(why: string): Promise<void>;
  };
  const sent: string[] = [];
  const raw = { watching: true, close: async () => void (raw.watching = false) };
  const publication = {
    clearBackOff: () => undefined,
    release: async () => {
      sent.push('off');
      if (sent.length === 1) await device.streamEnded('stream-ended');
    },
    url: async () => void sent.push('on'),
  };
  device.homey = {};
  device.getSetting = () => true;
  device.setupVideo = async () => undefined;
  device.unpublishLocal = () => undefined;
  device.rtspRelay = { watching: false, hold: () => undefined, close: async () => undefined, serve: async () => '' };
  device.rawVideo = raw;
  device.publication = publication;
  return { device, publication, sent };
}

test('turning live video off with somebody watching does not publish the camera again', async () => {
  const { device, sent } = await watchedCamera();
  await device.reworkVideo();
  expect(sent).toEqual(['off']);
});

test('live video turned off while the camera is being published again leaves it off', async () => {
  const { device, publication, sent } = await watchedCamera();
  sent.push('earlier');
  publication.url = async () => {
    await device.reworkVideo();
    sent.push('on');
  };
  await device.streamEnded('stream-ended');
  expect(sent.at(-1)).toBe('off');
  expect(device.publication).toBeUndefined();
});

test('a stall restarts only a publication the app can turn off; the 404 that follows restarts any', async () => {
  for (const isOwned of [true, false]) {
    const { device, publication, sent } = await watchedCamera();
    Object.assign(publication, { isOwned, release: async () => void sent.push('off') });
    await device.streamEnded('stream-stalled');
    expect(sent.slice(0, 2)).toEqual(isOwned ? ['off', 'on'] : []);
    if (isOwned) continue;
    await device.streamEnded('not-serving');
    expect(sent.slice(0, 2)).toEqual(['off', 'on']);
  }
});

test('live video turned off and on again keeps owning the camera it withdrew', async () => {
  const { RtspPublication } = await import('../lib/rtsp-video.js');
  const { device } = await watchedCamera();
  const sent: string[] = [];
  const build = async () =>
    new RtspPublication({
      rtsp: { publish: async () => void sent.push('on'), withdraw: async () => void sent.push('off') },
      reportedUrl: async () => 'rtsp://u:p@10.0.0.5/live0',
      // The camera's record goes on saying "published" after the withdraw, freshly dated.
      isPublished: () => sent.length > 0,
      publishedReadingAt: () => Date.now() + 1000,
      probe: async () => (sent.at(-1) === 'on' ? 200 : 404),
      wait: async () => undefined,
    } as never);
  const publication = await build();
  device.publication = publication;
  await publication.url();
  await device.reworkVideo();
  const adopted = (device.reclaimed ?? (await build())) as InstanceType<typeof RtspPublication>;
  await adopted.url();
  await adopted.release();
  expect(adopted.isForeign).toBe(false);
  expect(sent.filter((s) => s === 'on')).toHaveLength(2);
  expect(sent.at(-1)).toBe('off');
});

test('live video turned off and on again tries a camera that failed right away', async () => {
  const { RtspPublication } = await import('../lib/rtsp-video.js');
  const { device } = await watchedCamera();
  let reported: string | undefined;
  const publication = new RtspPublication({
    rtsp: { publish: async () => undefined, withdraw: async () => undefined },
    reportedUrl: async () => reported,
    probe: async () => 200,
    wait: async () => undefined,
  } as never);
  device.publication = publication;
  expect(await publication.url()).toBeUndefined();
  reported = 'rtsp://u:p@10.0.0.5/live0';
  expect(await publication.url()).toBeUndefined();
  await device.reworkVideo();
  const adopted = device.reclaimed as InstanceType<typeof RtspPublication>;
  expect(await adopted.url()).toBe(reported);
  await adopted.release();
});

test('a battery health of 0 left by an older version is cleared, and a real one is kept', async () => {
  const { EufyDeviceBase } = await import('../lib/device-base.js');
  const { capabilitiesFor } = await import('../lib/capability-map.js');
  const { Device } = await import('@mega-yfue/eufy-sdk');
  const HEALTH = 'eufy_battery_batteryhealth';
  const params = { 1101: '84', 1198: '0' };
  const dev = Device.fromRecord(SN, { deviceType: 30, model: 'T8210', category: 'eufy_security', params });
  dev.bindActions(
    { deviceType: 30, model: 'T8210', codec: 'camera', channel: 0, paramIds: new Set([1101, 1198]) },
    { dispatch: async () => undefined } as never,
  );
  const { bindings } = capabilitiesFor(dev.describe(), 'doorbell');
  expect([...bindings.keys()]).toContain(HEALTH);

  const held: Record<string, unknown> = { [HEALTH]: 0 };
  const device = Object.assign(Object.create(EufyDeviceBase.prototype), {
    dev,
    hasCapability: (id: string) => id in held,
    getCapabilityValue: (id: string) => held[id],
    setCapabilityValue: async (id: string, value: unknown) => void (held[id] = value),
  });
  await device.publishRead(HEALTH, bindings.get(HEALTH));
  expect(held[HEALTH]).toBeNull();
  held[HEALTH] = 90;
  await device.publishRead(HEALTH, bindings.get(HEALTH));
  expect(held[HEALTH]).toBe(90);
});

test('live video turned off and on while the camera is still being opened leaves no wait behind', async () => {
  const { RtspPublication } = await import('../lib/rtsp-video.js');
  const { device } = await watchedCamera();
  let fail = (): void => undefined;
  const failing = new Promise<undefined>((resolve) => (fail = () => resolve(undefined)));
  let reads = 0;
  const publication = new RtspPublication({
    rtsp: { publish: async () => undefined, withdraw: async () => undefined },
    reportedUrl: async () => (reads++ ? 'rtsp://u:p@10.0.0.5/live0' : failing),
    probe: async () => 404,
    wait: async () => undefined,
  } as never);
  device.publication = publication;
  const opening = publication.url();
  await device.reworkVideo();
  const adopted = device.reclaimed as InstanceType<typeof RtspPublication>;
  const again = adopted.url();
  fail();
  expect(await opening).toBeUndefined();
  const before = reads;
  await again;
  expect(reads).toBeGreaterThan(before);
  await adopted.release();
});

test('a publication sends its commands to the device of the latest sign-in', async () => {
  const { device } = await watchedCamera();
  const sent: string[] = [];
  const signIn = (name: string) => {
    const rtsp = { publish: async () => void sent.push(`${name} on`), withdraw: async () => void sent.push(`${name} off`) };
    device.dev = { rtsp: () => rtsp, getProperties: () => ({}) };
    return rtsp;
  };
  device.homey = { app: { reportedRtspUrlFor: async () => undefined } };
  device.hasCapability = () => false;
  device.getAvailable = () => true;
  device.getStoreValue = () => undefined;
  device.setStoreValue = async () => undefined;
  const publication = await (device.publicationFor as (rtsp: unknown) => Promise<{ opts: { rtsp: { publish(): Promise<void>; withdraw(): Promise<void> } } }>)(signIn('first'));
  signIn('second');
  await publication.opts.rtsp.publish();
  await publication.opts.rtsp.withdraw();
  expect(sent).toEqual(['second on', 'second off']);
});

test('a camera names the picture work of the last minute for the memory line, and nothing older', async () => {
  const { EufyCameraDevice } = await import('../lib/camera-device.js');
  const device = new EufyCameraDevice() as unknown as Record<string, unknown> & { mediaActivity(now?: number): string | undefined };
  device.getName = () => 'Doorbell';
  expect(device.mediaActivity()).toBeUndefined();
  device.eventPicture = { at: 1_000, what: ' (9 bytes, 1176×880)' };
  device.capturing = Promise.resolve();
  expect(device.mediaActivity(13_000)).toBe('Doorbell taking a snapshot + event picture 12 s ago (9 bytes, 1176×880)');
  device.capturing = undefined;
  expect(device.mediaActivity(61_000)).toBeUndefined();
});

test('Always on refuses switching off, and nothing else', async () => {
  const { EufyCameraDevice } = await import('../lib/camera-device.js');
  const settings: Record<string, unknown> = { alwaysOn: true };
  const listeners: Record<string, (value: unknown) => Promise<void>> = {};
  const writeInstalled = vi.fn(async () => undefined);
  const device = new EufyCameraDevice() as unknown as { listen(id: string): void };
  Object.assign(device, {
    homey: { __: (key: string) => key },
    getSetting: (key: string) => settings[key],
    registerCapabilityListener: (id: string, fn: (value: unknown) => Promise<void>) => void (listeners[id] = fn),
    writeInstalled,
  });
  device.listen('onoff');
  device.listen('eufy_light_light');

  await expect(listeners.onoff!(false)).rejects.toThrow('error.always_on');
  expect(writeInstalled).not.toHaveBeenCalled();
  await listeners.onoff!(true);
  await listeners.eufy_light_light!(false);
  settings.alwaysOn = false;
  await listeners.onoff!(false);
  expect(writeInstalled.mock.calls).toEqual([['onoff', true], ['eufy_light_light', false], ['onoff', false]]);
});

test('a camera without RTSP relays by default, until its owner chooses or it reports RTSP', async () => {
  const { EufyCameraDevice } = await import('../lib/camera-device.js');
  const settings: Record<string, unknown> = { liveVideo: 'rtsp', liveVideoStatus: '' };
  const store: Record<string, unknown> = {};
  const start = async (dev: object) => {
    const device = new EufyCameraDevice() as unknown as Record<string, unknown> & {
      setupVideo(): Promise<void>;
      onSettings(change: { changedKeys: string[] }): Promise<void>;
    };
    Object.assign(device, {
      sn: SN,
      dev,
      homey: {
        platform: 'local',
        setTimeout: () => undefined,
        videos: { createVideoOther: async () => ({ registerVideoUrlListener: () => undefined }) },
        app: { liveEgress: { publish: async () => 'http://127.0.0.1:1/live' } },
      },
      getSettings: () => settings,
      getSetting: (key: string) => settings[key],
      setSettings: async (next: object) => void Object.assign(settings, next),
      getStoreValue: (key: string) => store[key],
      setStoreValue: async (key: string, value: unknown) => void (store[key] = value),
      unsetStoreValue: async (key: string) => void delete store[key],
      registerVideo: async () => undefined,
      setupRtspVideo: async () => 'rtsp' in dev,
    });
    await device.setupVideo();
    return device;
  };
  const camera = () => ({ live: vi.fn() });
  const rtsp = () => ({ publish: vi.fn(), withdraw: vi.fn() });

  const first = await start({ camera });
  expect(settings.liveVideo).toBe('relay');
  expect(first.videoPath).toBe('local');
  expect(settings.liveVideoStatus).toBe('Registered: relayed through this app, because this camera has no RTSP.');

  await start({ camera, rtsp });
  expect(settings.liveVideo).toBe('rtsp');

  const chosen = await start({ camera });
  expect(settings.liveVideo).toBe('relay');
  settings.liveVideo = 'rtsp';
  await chosen.onSettings({ changedKeys: ['liveVideo'] });
  expect((await start({ camera })).videoPath).toBeUndefined();
  expect(settings.liveVideo).toBe('rtsp');
});

test('a light with white channels writes its temperature through them, and keeps the mode in step', async () => {
  const { EufyDeviceBase } = await import('../lib/device-base.js');
  const held: Record<string, unknown> = { light_hue: 0.3, light_saturation: 1, light_temperature: 0.5, light_mode: 'color' };
  let run: (values: Record<string, unknown>) => Promise<void> = async () => undefined;
  const callBound = vi.fn(async () => undefined);
  const device = new EufyDeviceBase() as unknown as { registerColorListener(): void };
  Object.assign(device, {
    bindings: new Map(Object.keys(held).map((id) => [id, { color: true }])),
    getCapabilityValue: (id: string) => held[id],
    setCapabilityValue: async (id: string, value: unknown) => void (held[id] = value),
    registerMultipleCapabilityListener: (ids: string[], listener: typeof run) => {
      expect(ids).toEqual(Object.keys(held));
      run = listener;
    },
    callBound,
    log: () => undefined,
  });
  device.registerColorListener();

  await run({ light_temperature: 1 });
  expect(callBound).toHaveBeenLastCalledWith('smart_light', 'setColorRgbcw', [{ red: 0, green: 0, blue: 0, warmWhite: 255, coldWhite: 0 }]);
  expect(held.light_mode).toBe('temperature');

  await run({ light_hue: 0, light_saturation: 1 });
  expect(callBound).toHaveBeenLastCalledWith('smart_light', 'setColor', [{ red: 255, green: 0, blue: 0 }]);
  expect(held.light_mode).toBe('color');
});

test('a push that names nobody does not erase the name a push beside it gave', async () => {
  const { EufyCameraDevice } = await import('../lib/camera-device.js');
  vi.useFakeTimers();
  try {
    const device = new EufyCameraDevice() as unknown as {
      fireTriggers(event: string, payload: unknown, seen: unknown): Promise<void>;
      runClientCondition(question: string, values: unknown): Promise<boolean>;
    };
    Object.assign(device, {
      getSetting: () => undefined,
      homey: {
        app: { faces: { nameFor: async (claim?: { name?: string }) => claim?.name, noteUnclaimedPush: () => undefined } },
        flow: { getDeviceTriggerCard: () => ({ trigger: async () => undefined }) },
      },
    });
    Object.defineProperty(device, 'tile', { value: 'doorbell' });
    const alex = () => device.runClientCondition('detectedPersonContains', { person: 'alex' });
    const named = { claim: { ids: [], name: 'Alex glasses' } };

    await device.fireTriggers('personDetected', {}, named);
    await device.fireTriggers('personDetected', {}, {});
    expect(await alex(), 'the nameless push of the same visit').toBe(true);

    await vi.advanceTimersByTimeAsync(11_000);
    await device.fireTriggers('personDetected', {}, {});
    expect(await alex(), 'a later person nobody recognised').toBe(false);

    await device.fireTriggers('personDetected', {}, named);
    await device.fireTriggers('strangerDetected', {}, {});
    expect(await alex(), 'a reported stranger').toBe(false);
  } finally {
    vi.useRealTimers();
  }
});
