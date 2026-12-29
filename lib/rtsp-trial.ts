/**
 * TEST BRANCH ONLY, never to be merged: switch RTSP on once on a camera that does not report the switch.
 *
 * The SDK binds its RTSP control only on a camera that reports the switch. This run sends the same
 * commands anyway, once per app version, in the order the vendor app sets RTSP up for the first time: a
 * login, the switch, the test stream. It waits for the address the camera reports, and asks the RTSP port
 * itself when none comes. The login stays stored on the camera.
 *
 * It writes wire ids outside the SDK, which this repo's rules forbid in a release; a camera that does serve
 * belongs in the SDK, with this run's log as the evidence.
 *
 * The switch is a persistent device setting, so the run is built around turning it off again: the marker
 * is stored before the first "on", the "off" is sent whatever happened in between, and the marker is
 * cleared only by {@link settledOff}, so a run the app did not survive is finished by {@link recoverTrial}.
 */

import { EventEmitter } from 'node:events';

/** The RTSP publish switch, `CMD_NAS_SWITCH` in the SDK. */
export const RTSP_SWITCH = 1145;

/** The RTSP test stream, `CMD_NAS_TEST` in the SDK: the vendor app follows every accepted switch with it. */
export const RTSP_TEST = 1146;

/** The RTSP login, and the envelope it travels in and is answered under. */
const RTSP_LOGIN = 1287;
const SET_PAYLOAD = 1350;

/** The login's mode for a Digest challenge, the vendor app's own choice. */
const LOGIN_DIGEST = 2;

/** The path eufy cameras serve, asked for when the camera reports no address. */
const DEFAULT_PATH = '/live0';

/** How long one command may go unanswered. */
const ANSWER_MS = 10_000;

/** How long the camera may take to report its address after the switch. */
const URL_MS = 30_000;

/** What the two answers may take on top of {@link URL_MS}, which counts from the last command. */
const ANSWERS_MS = 2 * ANSWER_MS;

/** How often the reported address is asked for the stream, and how long apart. */
const DESCRIBE_ATTEMPTS = 6;
const DESCRIBE_SPACING_MS = 3_000;

/** How often the "off" is sent before it is left to the next start, and how long apart. */
const OFF_ATTEMPTS = 3;
const OFF_SPACING_MS = 5_000;

/** How long the camera gets to stop serving after a confirmed "off", before that is checked. */
const STOPPED_AFTER_MS = 5_000;

/**
 * What the device store remembers of an unfinished run: `sent` when nothing showed the camera took the
 * "on", `on` once it accepted it or reported an address.
 */
export type TrialMarker = 'sent' | 'on';

/** The part of an SDK P2P session this run uses. */
export interface TrialSession extends Pick<EventEmitter, 'on' | 'off'> {
  sendBytes(payload: Buffer, channel: number, command: number): boolean;
  sendSetPayload(command: number, payload: unknown, opts: { accountId: string; channel: number; mValue3: number }): void;
}

export interface RtspTrialPorts {
  /** Open the camera's P2P session, or answer the open one. */
  session(): Promise<TrialSession>;
  /** The body of the switch and test stream commands for this camera. */
  body(on: boolean): Buffer;
  channel: number;
  /** The login to store, and the account id it is sent with. */
  login: { accountId: string; username: string; password: string };
  /** The camera's address on the local network, when its record states one. */
  host?: string;
  /** Ask the camera's RTSP port for a path: the status it answers, or why it did not. */
  probe(host: string, path: string): Promise<{ status?: number; why?: string }>;
  remember(marker: TrialMarker | null): Promise<void>;
  /** The RTSP status the address answers with, using its own credentials. */
  describe(url: string): Promise<number | undefined>;
  /** One picture off the stream: its size, `failed`, or `no-decoder` on a host that cannot decode. */
  picture(url: string): Promise<{ width: number; height: number } | 'failed' | 'no-decoder'>;
  wait(ms: number): Promise<void>;
  log(message: string): void;
}

/** What the camera did with the "on". */
export type TrialOutcome =
  | { kind: 'not-sent'; reason: string }
  | { kind: 'refused'; code: number }
  | { kind: 'silent' }
  /** `port` is what the RTSP port itself did when it was asked. */
  | { kind: 'no-address'; port: string }
  | { kind: 'not-serving'; status: number | undefined }
  | { kind: 'no-picture' }
  | { kind: 'failed'; reason: string }
  | { kind: 'serves'; picture?: { width: number; height: number } };

/** What the camera did with the "off". `refused` carries the code it answered. */
export type OffOutcome = { kind: 'confirmed' } | { kind: 'refused'; code: number } | { kind: 'unconfirmed' };

export interface TrialResult {
  outcome: TrialOutcome;
  /** Absent when nothing was sent, so nothing had to be switched off. */
  off?: OffOutcome;
  /** Whether the address still answered after a confirmed "off"; absent when that was not checked. */
  stillServing?: boolean;
}

/** One armed wait for an event; `cancel` ends it with `undefined` and removes the listener. */
interface Waiting<T> {
  result: Promise<T | undefined>;
  cancel(): void;
}

function waitFor<P, T>(
  session: TrialSession,
  event: string,
  pick: (payload: P) => T | undefined,
  ms: number,
): Waiting<T> {
  let settle: (value?: T) => void = () => {};
  const result = new Promise<T | undefined>((resolve) => {
    const listener = (payload: P): void => {
      const value = pick(payload);
      if (value !== undefined) settle(value);
    };
    const timer = setTimeout(() => settle(), ms);
    settle = (value) => {
      clearTimeout(timer);
      session.off(event, listener);
      resolve(value);
    };
    session.on(event, listener);
  });
  return { result, cancel: () => settle() };
}

/** Wait for the camera's answer to a command: its result code, `undefined` when it gave none in time. */
function answerTo(session: TrialSession, channel: number, command: number): Waiting<number> {
  return waitFor(
    session,
    'commandResult',
    (r: { code: number; channel: number; commandId: number }) =>
      r.commandId === command && r.channel === channel ? r.code : undefined,
    ANSWER_MS,
  );
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const said = (code: number | undefined): string => (code === undefined ? 'no answer' : `answered ${code}`);

/** Send one command "off" until the camera answers it. A refusal is an answer: repeating it changes nothing. */
async function sendOff(ports: RtspTrialPorts, command: number, name: string): Promise<OffOutcome> {
  for (let attempt = 1; attempt <= OFF_ATTEMPTS; attempt++) {
    if (attempt > 1) await ports.wait(OFF_SPACING_MS);
    try {
      const session = await ports.session();
      const answer = answerTo(session, ports.channel, command);
      if (!session.sendBytes(ports.body(false), ports.channel, command)) {
        answer.cancel();
        throw new Error('the session is not connected');
      }
      const code = await answer.result;
      ports.log(`${name} off, attempt ${attempt}: ${said(code)}`);
      if (code !== undefined) return code === 0 ? { kind: 'confirmed' } : { kind: 'refused', code };
    } catch (err) {
      ports.log(`${name} off, attempt ${attempt}: not sent (${messageOf(err)})`);
    }
  }
  return { kind: 'unconfirmed' };
}

/**
 * Switch RTSP off, then the test stream, as the vendor app does. A test stream the camera took and did not
 * confirm off counts against the whole, since it may still be running.
 */
async function switchOff(ports: RtspTrialPorts, testTook = false): Promise<OffOutcome> {
  const off = await sendOff(ports, RTSP_SWITCH, 'switch');
  const test = await sendOff(ports, RTSP_TEST, 'test stream');
  return off.kind === 'confirmed' && testTook ? test : off;
}

/**
 * Whether nothing is left to switch off: the camera confirmed the "off", or it refused both ways. An
 * "off" refused by a camera that took the "on" leaves the switch on.
 */
function settledOff(off: OffOutcome, marker: TrialMarker): boolean {
  return off.kind === 'confirmed' || (off.kind === 'refused' && marker === 'sent');
}

/** Clear the marker; a store that fails to only costs one more "off" at the next start. */
async function forget(ports: RtspTrialPorts): Promise<void> {
  await ports.remember(null).catch((err: unknown) => ports.log(`could not clear the marker: ${messageOf(err)}`));
}

/** Store a login, as the vendor app does before the first switch. Whatever the answer, the run goes on. */
async function storeLogin(ports: RtspTrialPorts, session: TrialSession): Promise<void> {
  const { accountId, username, password } = ports.login;
  const answer = answerTo(session, ports.channel, SET_PAYLOAD);
  try {
    session.sendSetPayload(
      RTSP_LOGIN,
      { mode: LOGIN_DIGEST, username, passwd: password },
      { accountId, channel: ports.channel, mValue3: 0 },
    );
    ports.log(`login: ${said(await answer.result)}`);
  } catch (err) {
    ports.log(`login: not sent (${messageOf(err)})`);
  } finally {
    answer.cancel();
  }
}

/** Ask the RTSP port directly, and say in words what it did. */
async function askPort(ports: RtspTrialPorts, when: string): Promise<{ status?: number; words: string }> {
  if (!ports.host) return { words: 'its local address is not known' };
  const { status, why } = await ports.probe(ports.host, DEFAULT_PATH).catch((err: unknown) => ({
    status: undefined,
    why: messageOf(err),
  }));
  const words = status === undefined ? `closed or silent, ${why ?? 'no answer'}` : `answers ${status}`;
  ports.log(`RTSP port ${when}: ${words}`);
  return { status, words };
}

/** What switching on needs to report back: that the camera took a step, and the address in use. */
interface Took {
  switch(): Promise<void>;
  test(): void;
  address(url: string): void;
}

/** Switch on, and follow the camera as far as it goes. */
async function switchOn(ports: RtspTrialPorts, session: TrialSession, took: Took): Promise<TrialOutcome> {
  await askPort(ports, 'before');
  const address = waitFor(
    session,
    'rtspUrl',
    (r: { channel: number; url: string }) => (r.channel === ports.channel ? r.url : undefined),
    ANSWERS_MS + URL_MS,
  );
  const answer = answerTo(session, ports.channel, RTSP_SWITCH);
  let test: Waiting<number> | undefined;
  try {
    if (!session.sendBytes(ports.body(true), ports.channel, RTSP_SWITCH)) {
      return { kind: 'not-sent', reason: 'the session is not connected' };
    }
    const code = await answer.result;
    ports.log(`switch on: ${said(code)}`);
    if (code !== undefined && code !== 0) return { kind: 'refused', code };
    if (code === 0) {
      await took.switch();
      test = answerTo(session, ports.channel, RTSP_TEST);
      took.test();
      const sent = session.sendBytes(ports.body(true), ports.channel, RTSP_TEST);
      if (!sent) test.cancel();
      ports.log(`test stream on: ${sent ? said(await test.result) : 'not sent'}`);
    }

    let url = await address.result;
    if (url) {
      ports.log('the camera reported an RTSP address');
      await took.switch();
    } else {
      ports.log('no RTSP address reported');
      const port = await askPort(ports, 'after');
      if (port.status !== 200) {
        return code === undefined ? { kind: 'silent' } : { kind: 'no-address', port: port.words };
      }
      const { username, password } = ports.login;
      url = `rtsp://${username}:${password}@${ports.host}${DEFAULT_PATH}`;
      await took.switch();
    }
    took.address(url);

    let status: number | undefined;
    for (let attempt = 1; attempt <= DESCRIBE_ATTEMPTS; attempt++) {
      if (attempt > 1) await ports.wait(DESCRIBE_SPACING_MS);
      status = await ports.describe(url);
      ports.log(`stream check ${attempt}: ${status ?? 'no answer'}`);
      if (status === 200) break;
    }
    if (status !== 200) return { kind: 'not-serving', status };

    const picture = await ports.picture(url);
    if (picture === 'failed') return { kind: 'no-picture' };
    return picture === 'no-decoder' ? { kind: 'serves' } : { kind: 'serves', picture };
  } finally {
    answer.cancel();
    test?.cancel();
    address.cancel();
  }
}

/** Run the test once. Never throws after the "on" was sent, and always sends the "off" then. */
export async function runTrial(ports: RtspTrialPorts): Promise<TrialResult> {
  let session: TrialSession;
  try {
    session = await ports.session();
    await ports.remember('sent');
  } catch (err) {
    return { outcome: { kind: 'not-sent', reason: messageOf(err) } };
  }

  let marker: TrialMarker = 'sent';
  let testTook = false;
  let url: string | undefined;
  let outcome: TrialOutcome;
  try {
    await storeLogin(ports, session);
    outcome = await switchOn(ports, session, {
      switch: async () => {
        if (marker === 'on') return;
        marker = 'on';
        await ports.remember('on').catch((err: unknown) => ports.log(`could not store the marker: ${messageOf(err)}`));
      },
      test: () => {
        testTook = true;
      },
      address: (reported) => {
        url = reported;
      },
    });
  } catch (err) {
    ports.log(`the test failed: ${messageOf(err)}`);
    outcome = { kind: 'failed', reason: messageOf(err) };
  }
  if (outcome.kind === 'not-sent') {
    await forget(ports);
    return { outcome };
  }

  const off = await switchOff(ports, testTook);
  if (settledOff(off, marker)) await forget(ports);
  if (off.kind !== 'confirmed' || !url) return { outcome, off };
  await ports.wait(STOPPED_AFTER_MS);
  const after = await ports.describe(url).catch(() => undefined);
  ports.log(`after the off, the address answers: ${after ?? 'nothing'}`);
  return { outcome, off, stillServing: after === 200 };
}

/**
 * Finish a run the app did not survive. A camera that never showed it took the "on" is asked for one
 * round only, since one that ignores the command would otherwise be woken for it at every start.
 */
export async function recoverTrial(ports: RtspTrialPorts, marker: TrialMarker): Promise<OffOutcome> {
  const off = await switchOff(ports);
  if (marker === 'sent' || settledOff(off, marker)) await forget(ports);
  return off;
}

function describeOutcome(outcome: TrialOutcome): string {
  switch (outcome.kind) {
    case 'not-sent':
      return `Not tested: the camera could not be reached (${outcome.reason}).`;
    case 'refused':
      return `No RTSP: the camera refused the command (code ${outcome.code}).`;
    case 'silent':
      return 'No RTSP: the camera did not answer the command.';
    case 'no-address':
      return `No RTSP: the camera accepted the command but reported no address (RTSP port: ${outcome.port}).`;
    case 'not-serving':
      return `No RTSP: the camera reported an address but did not serve it (${outcome.status ?? 'no answer'}).`;
    case 'no-picture':
      return 'Unclear: the stream answered but gave no picture.';
    case 'failed':
      return `Unclear: the test failed halfway (${outcome.reason}).`;
    case 'serves':
      return outcome.picture
        ? `RTSP works: got a ${outcome.picture.width}x${outcome.picture.height} picture.`
        : 'RTSP answers; the picture was not tested, because this Homey has no decoder.';
  }
}

function describeOff({ outcome, off, stillServing }: TrialResult): string {
  if (!off) return '';
  if (stillServing) return ' WARNING: the camera confirmed switching off but still streams.';
  if (off.kind === 'confirmed') return ' Switched off again.';
  if (off.kind === 'refused') {
    const harmless = outcome.kind === 'refused' || outcome.kind === 'silent';
    return `${harmless ? '' : ' WARNING:'} The camera refused the off command (code ${off.code}).`;
  }
  return ' WARNING: switching off was not confirmed; the app tries again when it restarts.';
}

/** The result as one log line. Carries no address, serial or credentials. */
export function trialSummary(result: TrialResult): string {
  return describeOutcome(result.outcome) + describeOff(result);
}
