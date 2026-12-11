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
