import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { RTSP_SWITCH, RTSP_TEST, recoverTrial, runTrial, trialSummary, type RtspTrialPorts } from '../lib/rtsp-trial.js';

const URL_ = 'rtsp://user:pass@192.0.2.1/live0';

/** A camera answering the switch as told: a code, or `undefined` for silence. */
function camera(opts: {
  on?: number;
  off?: (number | undefined)[];
  url?: string;
  status?: number;
  afterOff?: number;
  picture?: { width: number; height: number } | 'failed' | 'no-decoder';
  offline?: number[];
  /** The test stream's answer, and what the RTSP port answers before and after the switch. */
  test?: number;
  testOff?: number;
  port?: (number | undefined)[];
}) {
  const sent: number[] = [];
  const tests: number[] = [];
  const logins: unknown[] = [];
  const ports_ = [...(opts.port ?? [])];
  const markers: (string | null)[] = [];
  const session = new EventEmitter() as EventEmitter & {
    sendBytes(p: Buffer, c: number, id: number): boolean;
    sendSetPayload(id: number, payload: unknown): void;
  };
  const offs = [...(opts.off ?? [0])];
  const say = (event: string, payload: unknown) => queueMicrotask(() => session.emit(event, payload));
  session.sendBytes = (payload, channel, commandId) => {
    if (commandId === RTSP_TEST) {
      tests.push(payload[0]!);
      const code = payload[0] ? (opts.test ?? 0) : (opts.testOff ?? 0);
      if (code !== 99) say('commandResult', { code, channel, commandId });
      return true;
    }
    expect(commandId).toBe(RTSP_SWITCH);
    sent.push(payload[0]!);
    const code = payload[0] ? opts.on : offs.shift();
    say('commandResult', { code: 0, channel, commandId: 1 });
    say('rtspUrl', { channel: channel + 1, url: 'rtsp://192.0.2.9/other' });
    if (code !== undefined) say('commandResult', { code, channel, commandId });
    if (payload[0] && opts.url) say('rtspUrl', { channel, url: opts.url });
    return true;
  };
  session.sendSetPayload = (id, payload) => {
    expect(sent).toEqual([]);
    logins.push([id, payload]);
    say('commandResult', { code: 0, channel: 0, commandId: 1350 });
  };
  let opened = 0;
  const ports: RtspTrialPorts = {
    session: async () => {
      if (opts.offline?.includes(++opened)) throw new Error('unreachable');
      return session as never;
    },
    body: (on) => Buffer.from([on ? 1 : 0]),
    channel: 0,
    login: { accountId: 'a', username: 'u', password: 'p' },
    host: '192.0.2.1',
    probe: async () => {
      const status = ports_.shift();
      return status === undefined ? { why: 'ECONNREFUSED' } : { status };
    },
    remember: async (m) => void markers.push(m),
    describe: vi.fn(async () => (sent.includes(0) ? opts.afterOff : opts.status)),
    picture: async () => opts.picture ?? { width: 640, height: 360 },
    wait: async () => {},
    log: () => {},
  };
  return { ports, sent, tests, logins, markers, session };
}

const run = async <T>(work: Promise<T>): Promise<T> => {
  await vi.advanceTimersByTimeAsync(400_000);
  return work;
};

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

test('a camera that serves is switched off again and reported as working', async () => {
  const c = camera({ on: 0, url: URL_, status: 200 });
  const result = await run(runTrial(c.ports));
  expect(result).toEqual({ outcome: { kind: 'serves', picture: { width: 640, height: 360 } }, off: { kind: 'confirmed' }, stillServing: false });
  expect(c.sent).toEqual([1, 0]);
  expect(c.tests).toEqual([1, 0]);
  expect(c.logins).toEqual([[1287, { mode: 2, username: 'u', passwd: 'p' }]]);
  expect(c.markers).toEqual(['sent', 'on', null]);
  expect(trialSummary(result)).toBe('RTSP works: got a 640x360 picture. Switched off again.');
  expect(c.session.listenerCount('commandResult') + c.session.listenerCount('rtspUrl')).toBe(0);
});

test.each([
  ['refused', { on: -1, off: [-1] }, 'No RTSP: the camera refused the command (code -1). The camera refused the off command (code -1).', null],
  ['silent', { off: [0] }, 'No RTSP: the camera did not answer the command. Switched off again.', null],
  ['no-address', { on: 0 }, 'No RTSP: the camera accepted the command but reported no address (RTSP port: closed or silent, ECONNREFUSED). Switched off again.', null],
  ['not-serving', { on: 0, url: URL_, status: 404 }, 'No RTSP: the camera reported an address but did not serve it (404). Switched off again.', null],
  ['no-picture', { on: 0, url: URL_, status: 200, picture: 'failed' as const }, 'Unclear: the stream answered but gave no picture. Switched off again.', null],
  ['serves', { url: URL_, status: 200, picture: 'no-decoder' as const }, 'RTSP answers; the picture was not tested, because this Homey has no decoder. Switched off again.', null],
])('%s still sends the off', async (kind, opts, summary, marker) => {
  const c = camera(opts);
  const result = await run(runTrial(c.ports));
  expect(result.outcome.kind).toBe(kind);
  expect(c.sent).toContain(0);
  expect(trialSummary(result)).toBe(summary);
  expect(c.markers.at(-1)).toBe(marker);
});

test('a step that throws still sends the off', async () => {
  const c = camera({ on: 0, url: URL_, status: 200 });
  c.ports.picture = async () => { throw new Error('decoder crashed'); };
  const result = await run(runTrial(c.ports));
  expect(result.outcome).toEqual({ kind: 'failed', reason: 'decoder crashed' });
  expect(result.off).toEqual({ kind: 'confirmed' });
});

test('an off that is lost or cannot be sent is repeated', async () => {
  const c = camera({ on: 0, off: [undefined, 0], offline: [2] });
  expect((await run(runTrial(c.ports))).off).toEqual({ kind: 'confirmed' });
  expect(c.sent).toEqual([1, 0, 0]);
});

test('an off that is never confirmed, or refused after an accepted on, keeps the marker and warns', async () => {
  for (const off of [[], [-1]]) {
    const c = camera({ on: 0, off });
    const result = await run(runTrial(c.ports));
    expect(c.markers).toEqual(['sent', 'on']);
    expect(trialSummary(result)).toContain('WARNING');
  }
});

test('a camera that still streams after the off is reported', async () => {
  const result = await run(runTrial(camera({ on: 0, url: URL_, status: 200, afterOff: 200 }).ports));
  expect(trialSummary(result)).toContain('still streams');
});

test('nothing is sent when the camera is unreachable or the marker cannot be stored', async () => {
  const away = camera({ offline: [1] });
  expect((await run(runTrial(away.ports))).outcome.kind).toBe('not-sent');
  const full = camera({});
  full.ports.remember = async () => { throw new Error('store'); };
  expect((await run(runTrial(full.ports))).outcome.kind).toBe('not-sent');
  expect([...away.sent, ...full.sent]).toEqual([]);
});

test('an interrupted run is switched off at the next start; a camera that took it is asked until it confirms', async () => {
  const done = camera({ off: [0] });
  await run(recoverTrial(done.ports, 'on'));
  expect([done.sent, done.markers]).toEqual([[0], [null]]);
  const quiet = camera({ off: [] });
  await run(recoverTrial(quiet.ports, 'on'));
  expect([quiet.sent, quiet.markers]).toEqual([[0, 0, 0], []]);
  const never = camera({ off: [] });
  await run(recoverTrial(never.ports, 'sent'));
  expect(never.markers).toEqual([null]);
});

test('a camera that serves without reporting an address is found on its port', async () => {
  const c = camera({ on: 0, status: 200, port: [undefined, 200] });
  const result = await run(runTrial(c.ports));
  expect(result.outcome.kind).toBe('serves');
  expect(c.ports.describe).toHaveBeenCalledWith('rtsp://u:p@192.0.2.1/live0');
  expect(c.tests).toEqual([1, 0]);
});

test('a login that cannot be sent does not stop the run', async () => {
  const c = camera({ on: 0, url: URL_, status: 200 });
  c.session.sendSetPayload = () => { throw new Error('not connected'); };
  expect((await run(runTrial(c.ports))).outcome.kind).toBe('serves');
});

test('a test stream that is never confirmed off keeps the marker and warns', async () => {
  const c = camera({ on: 0, testOff: 99 });
  const result = await run(runTrial(c.ports));
  expect(c.tests).toEqual([1, 0, 0, 0]);
  expect(c.markers).toEqual(['sent', 'on']);
  expect(trialSummary(result)).toContain('WARNING');
});
