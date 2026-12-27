import assert from 'node:assert/strict';
import { afterEach, beforeEach, test, vi } from 'vitest';
import { EufyMega } from '@mega-yfue/eufy-sdk';
import { repeatRtspStart, type P2PRouter } from '../lib/rtsp-start.js';

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

function fakeRouter() {
  const sent: string[] = [];
  let push: (url: string) => void = () => {};
  const p2p: P2PRouter = {
    dispatchCommand: async (_sn, cmd) => sent.push(`sdk ${cmd.param}`) > 0,
    readReportedRtspUrl: async () => 'the SDK read',
    stationKeyOf: () => 'station',
    sendUnansweredScalar: async (_sn, cmd, value, _pair, station) => sent.push(`${cmd}=${value}${station ? ' station' : ''}`) > 0,
    resolveSession: async () => ({ session: {}, channel: 0 }),
    awaitRtspUrl: () => new Promise((resolve) => void (push = resolve)),
  };
  return { client: { p2p } as unknown as EufyMega, p2p, sent, push: (url: string) => push(url) };
}

const publish = (value: number, stationAccount?: true) => ({ kind: 'set-param', param: 1145, value, stationAccount });
const times = (n: number, ...what: string[]) => Array.from({ length: n }, () => what).flat();

test('the installed SDK still has everything the repeated start uses', () => {
  assert.equal(repeatRtspStart(new EufyMega({} as never)), true);
});

test('a start sends the switch five times, then the switch and the livestream test, then a withdraw last', async () => {
  const { client, p2p, sent, push } = fakeRouter();
  repeatRtspStart(client);
  const published = p2p.dispatchCommand('cam', publish(1));
  const url = p2p.readReportedRtspUrl('cam');
  await vi.advanceTimersByTimeAsync(1_300);
  await published;
  push('rtsp://cam');
  assert.equal(await url, 'rtsp://cam');
  const withdrawn = p2p.dispatchCommand('cam', publish(0));
  await vi.advanceTimersByTimeAsync(5_000);
  await withdrawn;
  assert.deepEqual(sent, [...times(5, '1145=1'), ...times(5, '1145=1', '1146=1'), ...times(5, '1145=0')]);
});

test('the account of the command is kept, and other commands go through the SDK as before', async () => {
  const { client, p2p, sent } = fakeRouter();
  repeatRtspStart(client);
  void p2p.dispatchCommand('cam', publish(1, true));
  await vi.advanceTimersByTimeAsync(2_000);
  await p2p.dispatchCommand('cam', { kind: 'set-param', param: 1035, value: 1 });
  assert.deepEqual(sent, [...times(5, '1145=1 station'), 'sdk 1035']);
});

test('an SDK without those internals keeps its own start', async () => {
  const { client, p2p } = fakeRouter();
  delete (p2p as Partial<P2PRouter>).sendUnansweredScalar;
  assert.equal(repeatRtspStart(client), false);
  assert.equal(await p2p.readReportedRtspUrl('cam'), 'the SDK read');
});
