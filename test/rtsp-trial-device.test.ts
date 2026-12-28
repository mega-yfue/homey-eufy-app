import { EufyMega } from '@mega-yfue/eufy-sdk';
import { expect, test, vi } from 'vitest';
import { useFfmpeg } from '../lib/ffmpeg.js';

/** The real camera class and the real SDK client; only Homey and the P2P connection are stand-ins. */
vi.mock('homey', () => {
  class Device {
    log(): void {}
    error(): void {}
  }
  return { default: { Device, Driver: class {}, App: class {} } };
});

const SN = 'T81A0P0000000000';
const OWN = '0'.repeat(40);

interface Sent {
  payload: string;
  channel: number;
  command: number;
}

/** A signed-in client holding one standalone camera, its connection answering every send with code 0. */
function clientWith(params: Record<number, string>): { client: EufyMega; sent: Sent[] } {
  const client = new EufyMega({ email: 't@example.com', password: 'x' } as never);
  const inner = client as unknown as {
    mega: object;
    registry: { devices: unknown[] };
    p2p: { manager: { acquire: unknown; get: unknown } };
  };
  Object.defineProperty(inner.mega, 'auth', { get: () => ({ userId: OWN, authToken: 'x' }) });
  inner.registry.devices = [
    {
      sn: SN, model: 'T81A0', stationSn: SN, category: 'eufy_security', api: 'mega', realtime: 'p2p',
      p2pDid: 'XXXXXXX-000000-XXXXX', deviceClass: 'camera', params,
      raw: { device_sn: SN, device_model: 'T81A0', device_channel: 0, member: { admin_user_id: '1'.repeat(40), member_type: 1, member_user_id: OWN } },
    },
  ];
  const sent: Sent[] = [];
  const listeners = new Map<string, Set<(p: unknown) => void>>();
  const session = {
    isConnected: true,
    isClosed: false,
    on: (e: string, l: (p: unknown) => void) => void (listeners.get(e) ?? listeners.set(e, new Set()).get(e)!).add(l),
    off: (e: string, l: (p: unknown) => void) => void listeners.get(e)?.delete(l),
    once: (e: string, l: (p: unknown) => void) => session.on(e, l),
    emit: () => true,
    trace: () => {},
    sendBytes: (payload: Buffer, channel: number, command: number) => {
      sent.push({ payload: payload.toString('hex'), channel, command });
      queueMicrotask(() => {
        for (const l of [...(listeners.get('commandResult') ?? [])]) l({ code: 0, channel, commandId: command });
      });
      return true;
    },
  };
  inner.p2p.manager.acquire = async () => session;
  inner.p2p.manager.get = () => session;
  vi.spyOn(client, 'getP2pSessions').mockReturnValue(new Map([[SN, session]]) as never);
  return { client, sent };
}

test('the trial sends exactly what the SDK sends a camera that reports the switch', async () => {
  const { EufyCameraDevice } = await import('../lib/camera-device.js');
  const reporting = clientWith({ 1101: '37', 1145: '0' });
  await reporting.client.setProperty(SN, 'rtspStream', true);
  await reporting.client.setProperty(SN, 'rtspStream', false);
  expect(reporting.sent.map((s) => s.command)).toEqual([1145, 1145]);

  const quiet = clientWith({ 1101: '37' });
  await expect(quiet.client.setProperty(SN, 'rtspStream', true)).rejects.toThrow('does not support');

  const settings: Record<string, unknown> = { rtspTrial: true, rtspTrialResult: '' };
  const store = new Map<string, unknown>();
  const device = new EufyCameraDevice() as unknown as Record<string, unknown> & { onSettings(e: { changedKeys: string[] }): Promise<void> };
  const devices = (quiet.client as unknown as { registry: { devices: unknown[] } }).registry.devices;
  Object.assign(device, {
    sn: SN,
    dev: {},
    homey: {
      app: { client: quiet.client, accountDevices: async () => devices },
      setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms / 1000),
    },
    hasCapability: () => false,
    getSetting: (k: string) => settings[k],
    getSettings: () => settings,
    setSettings: async (v: object) => void Object.assign(settings, v),
    getStoreValue: (k: string) => store.get(k) ?? null,
    setStoreValue: async (k: string, v: unknown) => void store.set(k, v),
    unsetStoreValue: async (k: string) => void store.delete(k),
  });
  useFfmpeg(undefined);
  vi.useFakeTimers();
  try {
    await device.onSettings({ changedKeys: ['rtspTrial'] });
    await vi.advanceTimersByTimeAsync(60_000);
  } finally {
    vi.useRealTimers();
    useFfmpeg();
  }
  expect(quiet.sent).toEqual(reporting.sent);
  expect(settings).toEqual({
    rtspTrial: false,
    rtspTrialResult: 'No RTSP: the camera accepted the command but reported no address. Switched off again.',
  });
  expect(store.size).toBe(0);
});
