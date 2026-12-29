import { EufyMega } from '@mega-yfue/eufy-sdk';
import { afterEach, expect, test, vi } from 'vitest';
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
afterEach(() => void vi.unstubAllEnvs());

const OWN = '0'.repeat(40);

interface Sent {
  payload: string;
  channel: number;
  command: number;
}

/** A signed-in client holding one standalone camera, its connection answering every send with code 0. */
function clientWith(params: Record<number, string>): { client: EufyMega; sent: Sent[]; logins: Record<string, unknown>[] } {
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
  const logins: Record<string, unknown>[] = [];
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
    sendSetPayload: (command: number, payload: unknown, opts: { accountId: string; channel: number; mValue3: number }) => {
      logins.push({ command, payload, accountId: opts.accountId, channel: opts.channel, mValue3: opts.mValue3 });
      queueMicrotask(() => {
        for (const l of [...(listeners.get('commandResult') ?? [])]) l({ code: 0, channel: opts.channel, commandId: 1350 });
      });
    },
  };
  inner.p2p.manager.acquire = async () => session;
  inner.p2p.manager.get = () => session;
  vi.spyOn(client, 'getP2pSessions').mockReturnValue(new Map([[SN, session]]) as never);
  return { client, sent, logins };
}

/** The camera class on that client, with a store of its own; `run` lets the scheduled trial finish. */
async function deviceOn(client: EufyMega, store = new Map<string, unknown>(), model = 'T81A0') {
  const { EufyCameraDevice } = await import('../lib/camera-device.js');
  const devices = (client as unknown as { registry: { devices: unknown[] } }).registry.devices;
  const logs: string[] = [];
  const device = new EufyCameraDevice() as unknown as Record<string, unknown> & { connect(): Promise<void> };
  const nothing = async () => undefined;
  const base = Object.getPrototypeOf(EufyCameraDevice.prototype) as { connect(): Promise<void> };
  vi.spyOn(base, 'connect').mockImplementation(nothing);
  Object.assign(device, {
    sn: SN,
    dev: { model },
    defaultStreamRestart: nothing,
    setupVideo: nothing,
    setupImages: nothing,
    registerSnapshotListener: () => {},
    startEventImageRepro: () => {},
    homey: {
      manifest: { version: '1.0.0' },
      app: { client, accountDevices: async () => devices },
      setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
    },
    log: (line: string) => void logs.push(line),
    hasCapability: () => false,
    getStoreValue: (k: string) => store.get(k) ?? null,
    setStoreValue: async (k: string, v: unknown) => void store.set(k, v),
    unsetStoreValue: async (k: string) => void store.delete(k),
  });
  const run = async () => {
    useFfmpeg(undefined);
    vi.useFakeTimers();
    try {
      await device.connect();
      await vi.advanceTimersByTimeAsync(200_000);
    } finally {
      vi.useRealTimers();
      useFfmpeg();
    }
  };
  return { device, store, logs, run };
}

test('the trial sends exactly what the SDK sends a camera that reports the switch', async () => {
  const reporting = clientWith({ 1101: '37', 1145: '0' });
  await reporting.client.setProperty(SN, 'rtspStream', true);
  await reporting.client.setProperty(SN, 'rtspStream', false);
  expect(reporting.sent.map((s) => s.command)).toEqual([1145, 1145]);

  const quiet = clientWith({ 1101: '37' });
  await expect(quiet.client.setProperty(SN, 'rtspStream', true)).rejects.toThrow('does not support');

  const { run, store, logs } = await deviceOn(quiet.client);
  await run();
  expect(quiet.sent.filter((s) => s.command === 1145)).toEqual(reporting.sent);
  expect(quiet.sent.filter((s) => s.command === 1146)).toEqual(reporting.sent.map((s) => ({ ...s, command: 1146 })));

  const { username, passwd } = quiet.logins[0]!.payload as Record<string, string>;
  expect(username).toMatch(/^aB1[0-9a-f]{13}$/);
  const camera = (await reporting.client.getDevice(SN)) as unknown as { rtsp(): { requireAuth(u: string, p: string): Promise<void> } };
  await camera.rtsp().requireAuth(username!, passwd!);
  expect(quiet.logins).toEqual(reporting.logins);

  expect(logs.at(-1)).toBe(
    '[rtsp-trial] RESULT: No RTSP: the camera accepted the command but reported no address (RTSP port: its local address is not known). Switched off again.',
  );
  expect([...store]).toEqual([['rtspTrialVersion', '1.0.0']]);

  const again = await deviceOn(quiet.client, store);
  await again.run();
  expect(quiet.sent).toHaveLength(4);
});

test('a camera that reports its switch during the wait is left alone', async () => {
  const late = clientWith({ 1101: '37' });
  const { run, device, logs } = await deviceOn(late.client);
  device.dev = { model: 'T81A0', rtsp: () => ({ publish: () => {}, withdraw: () => {} }) };
  await run();
  expect(late.sent).toEqual([]);
  expect(logs.at(-1)).toContain('skipped');
});

test('an interrupted trial is only switched off at the next start', async () => {
  const left = clientWith({ 1101: '37' });
  const { run, store } = await deviceOn(left.client, new Map([['rtspTrialMarker', 'on']]));
  await run();
  expect(left.sent.map((s) => s.command)).toEqual([1145, 1146]);
  expect(left.sent[0]!.payload.slice(0, 16)).toBe('0000000000000000');
  expect(store.size).toBe(0);
});

test('a published build tests only the T81A0; a developer run tests every camera at every start', async () => {
  const other = clientWith({ 1101: '37' });
  await (await deviceOn(other.client, new Map(), 'T8170')).run();
  expect(other.sent).toEqual([]);

  vi.stubEnv('DEBUG', '1');
  const { run, logs } = await deviceOn(other.client, new Map([['rtspTrialVersion', '1.0.0']]), 'T8170');
  await run();
  expect(logs[0]).toBe('[rtsp-trial] T8170: starts in 60 seconds');
  expect(other.sent.map((s) => s.command)).toEqual([1145, 1146, 1145, 1146]);
});
