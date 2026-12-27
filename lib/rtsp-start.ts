/**
 * Starts a P2P camera's RTSP with the switch and the livestream test repeated, unread and close together.
 *
 * A HomeBase camera started by one switch can go from 1080p to 4K within a second, which not every player follows.
 * The SDK sends each command once, as eufy's app does, so this puts the repeats in front of the SDK client's P2P
 * router. It uses SDK internals: `test/rtsp-start.test.ts` fails when an SDK update moves them, and at runtime the
 * SDK's own start is then left as it is.
 */
import type { EufyMega } from '@mega-yfue/eufy-sdk';

const SWITCH = 1145;
const LIVESTREAM_TEST = 1146;
const SENDS = 5;
const SPACING_MS = 200;
const URL_READ_TIMEOUT_MS = 30_000;

interface Command {
  kind: string;
  param?: number;
  value?: number;
  stationAccount?: boolean;
}

/** The parts of the SDK's P2P router this uses, by their names there. */
export interface P2PRouter {
  dispatchCommand(sn: string, cmd: Command): Promise<boolean>;
  readReportedRtspUrl(sn: string): Promise<string | undefined>;
  stationKeyOf(sn: string): string;
  sendUnansweredScalar(sn: string, cmd: number, value: number, pair: boolean, station: boolean): Promise<boolean>;
  resolveSession(sn: string, opts: { signal: AbortSignal }): Promise<{ session: unknown; channel: number }>;
  awaitRtspUrl(session: unknown, channel: number, signal: AbortSignal): Promise<string>;
}

const USED = [
  'dispatchCommand',
  'readReportedRtspUrl',
  'stationKeyOf',
  'sendUnansweredScalar',
  'resolveSession',
  'awaitRtspUrl',
] as const satisfies ReadonlyArray<keyof P2PRouter>;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Whether `client` could be given the repeated start; `false` leaves it untouched. */
export function repeatRtspStart(client: EufyMega, log: (message: string) => void = () => {}): boolean {
  const p2p = (client as unknown as { p2p?: P2PRouter }).p2p;
  if (!p2p || USED.some((name) => typeof p2p[name] !== 'function')) {
    log('[rtsp] this SDK has no place for the repeated start; using its own');
    return false;
  }

  // One station's sends run one after the other, so a withdraw is never followed by a late "on".
  const last = new Map<string, Promise<void>>();
  const send = (sn: string, cmds: number[], value: number, station = false): Promise<void> => {
    const key = p2p.stationKeyOf(sn);
    const sends = (last.get(key) ?? Promise.resolve()).then(async () => {
      for (let i = 0; i < SENDS; i++) {
        for (const cmd of cmds) await p2p.sendUnansweredScalar(sn, cmd, value, false, station);
        await sleep(SPACING_MS);
      }
      log(`[rtsp] sent ${cmds.join(' and ')} value ${value}, ${SENDS} times each`);
    });
    last.set(key, sends.catch(() => undefined));
    return sends;
  };

  const dispatch = p2p.dispatchCommand.bind(p2p);
  p2p.dispatchCommand = async (sn, cmd) => {
    if (cmd.kind !== 'set-param' || cmd.param !== SWITCH) return await dispatch(sn, cmd);
    await send(sn, [SWITCH], Number(cmd.value), cmd.stationAccount);
    return false; // sent, not answered
  };

  p2p.readReportedRtspUrl = async (sn) => {
    const signal = AbortSignal.timeout(URL_READ_TIMEOUT_MS);
    try {
      await sleep(SPACING_MS / 2); // lets a publish asked for at the same moment go first
      await last.get(p2p.stationKeyOf(sn));
      const { session, channel } = await p2p.resolveSession(sn, { signal });
      const url = p2p.awaitRtspUrl(session, channel, signal);
      send(sn, [SWITCH, LIVESTREAM_TEST], 1).catch((err: unknown) => log(`[rtsp] start not sent: ${String(err)}`));
      return await url;
    } catch (err) {
      log(`[rtsp] no URL from the camera: ${String(err)}`);
      return undefined;
    }
  };
  return true;
}
