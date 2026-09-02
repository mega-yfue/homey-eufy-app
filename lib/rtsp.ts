/**
 * eufy's own RTSP server — finding the URL, and PROVING it before Homey is given it.
 *
 * A eufy camera can publish its stream over plain RTSP on the local network: the station serves it
 * for a HomeBase-attached camera, the camera itself when standalone. That is a far shorter path than
 * this app's own HLS one — the fragments never enter this process, so there is no muxer, no P2P
 * session and no rolling window of 1080p video resident on a memory-constrained Homey. Homey's player
 * pulls straight from the station.
 *
 * **The SDK publishes the stream but does not report its URL.** `dev.rtsp()` has `publish()`,
 * `withdraw()` and `requireAuth()`, all verified on hardware; there is no read for the address the
 * device ends up serving on. So the URL has to be assembled here, from the serving device's LAN
 * address and a path — and a path is exactly the kind of thing that must not be guessed and shipped.
 *
 * Hence {@link discoverPath}: every candidate is confirmed with a real RTSP `DESCRIBE` against the
 * real device before it is used. A path that answers `200` (open) or `401` (challenged) is served; a
 * `404` is not. **The candidate list is a search order, not a claim** — nothing here asserts that a
 * eufy camera serves `/live0`, only that if it does, the device will say so. Nothing is handed to
 * Homey that the device has not answered on.
 *
 * The proper fix is a device-reported URL, which the vendor app appears to have; see
 * `docs/investigations/nas-test-stream.md`.
 */

import { createHash, randomBytes } from 'node:crypto';
import { createConnection } from 'node:net';

/** The port eufy serves RTSP on. The vendor app offers no way to change it. */
export const RTSP_PORT = 554;

/** A username and password stored on the device by `rtsp().requireAuth()`. */
export interface RtspCredentials {
  username: string;
  password: string;
}

/**
 * Mint credentials for one camera.
 *
 * 16 characters each, which is what the vendor app generates — its "13 character" rule is a frontend
 * validation and the firmware accepts any length (see the SDK's `SEND_SECURITY_PASSWD` evidence).
 * Alphanumeric only: these end up in a URL, and a password needing percent-encoding is a class of bug
 * that shows up as an unplayable stream rather than an error.
 */
export function generateCredentials(): RtspCredentials {
  return { username: token(16), password: token(16) };
}

const ALPHABET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

function token(length: number): string {
  // Rejection-free and unbiased enough for a LAN credential: 62 divides evenly into the 248 values
  // kept, and the rest are redrawn.
  const out: string[] = [];
  while (out.length < length) {
    for (const byte of randomBytes(length)) {
      if (byte >= 248) continue;
      out.push(ALPHABET[byte % 62]!);
      if (out.length === length) break;
    }
  }
  return out.join('');
}

/**
 * Paths to try, in order. **A search order, not a claim.**
 *
 * Every entry is confirmed against the device by {@link discoverPath} before it is used, so a wrong
 * guess here costs one failed `DESCRIBE` and nothing else. Ordered by how often each is reported to
 * work, so the common case usually answers on the first try.
 */
export const CANDIDATE_PATHS: readonly string[] = ['/live0', '/live', '/ch0_0.h264'];

/** How long a single `DESCRIBE` may take. A station on the LAN answers in milliseconds. */
const DESCRIBE_TIMEOUT_MS = 4000;

/**
 * Send one RTSP `DESCRIBE` and answer the numeric status, or `undefined` if the device never
 * answered one.
 *
 * Deliberately unauthenticated: the question is whether the path is *served*, and both `200` (open)
 * and `401` (challenged) answer yes. Sending credentials would only turn a useful `401` into a `200`
 * and lose the distinction.
 *
 * Written against a raw socket rather than a client library because this is four lines of a text
 * protocol and the alternative is a dependency on a Homey.
 */
/**
 * One `DESCRIBE` on one connection: the status, and the `WWW-Authenticate` challenge when the
 * answer was a 401. Headers are read to their end (`\r\n\r\n`) so the challenge is actually
 * captured; a status line with headers that never finish still resolves on the timeout with the
 * status it has, which beats reporting a talking server as silent.
 */
function describeOnce(
  host: string,
  path: string,
  {
    port = RTSP_PORT,
    timeoutMs = DESCRIBE_TIMEOUT_MS,
    authorization,
    failure,
  }: { port?: number; timeoutMs?: number; authorization?: string; failure?: (why: string) => void } = {},
): Promise<{ status?: number; challenge?: string }> {
  return new Promise((resolve) => {
    let settled = false;
    let received = '';
    const finish = (why?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      const status = /^RTSP\/1\.\d (\d{3})/.exec(received);
      if (!status) {
        // The socket error code is the fact that separates "reachable, nothing listening"
        // (ECONNREFUSED — the server is down) from "no route from THIS host" (ETIMEDOUT /
        // EHOSTUNREACH — a VLAN or firewall, even when a phone on another segment sees the server).
        if (why) failure?.(why);
        else if (received.includes('\r\n')) failure?.('answered, but not with RTSP');
        return resolve({});
      }
      const challenge = /^WWW-Authenticate:\s*(.+?)\r?$/im.exec(received)?.[1];
      resolve({ status: Number(status[1]), challenge });
    };

    const timer = setTimeout(() => finish(`no answer within ${timeoutMs} ms`), timeoutMs);
    const socket = createConnection({ host, port });
    socket.setNoDelay(true);

    socket.on('connect', () => {
      socket.write(
        `DESCRIBE rtsp://${host}:${port}${path} RTSP/1.0\r\n` +
          'CSeq: 1\r\n' +
          (authorization ? `Authorization: ${authorization}\r\n` : '') +
          'Accept: application/sdp\r\n\r\n',
      );
    });

    socket.on('data', (chunk) => {
      received += chunk.toString('latin1');
      if (received.includes('\r\n\r\n')) finish();
    });

    socket.on('error', (err) => finish((err as NodeJS.ErrnoException).code ?? err.message));
    socket.on('close', () => finish('closed without answering'));
  });
}

/**
 * The Authorization header answering a 401 challenge, or `undefined` for one this cannot answer.
 *
 * Digest is RFC 2617 MD5 (with and without `qop=auth`) — eufy's own default scheme, so a
 * credential CHECK has to speak it even though this app requests Basic for its own publications: a
 * device-reported URL's embedded pair can only be verified against whatever the device enforces.
 */
function authorizationFor(
  challenge: string | undefined,
  credentials: RtspCredentials,
  uri: string,
): string | undefined {
  const md5 = (v: string): string => createHash('md5').update(v).digest('hex');
  if (!challenge || /^basic/i.test(challenge)) {
    return `Basic ${Buffer.from(`${credentials.username}:${credentials.password}`).toString('base64')}`;
  }
  if (!/^digest/i.test(challenge)) return undefined;
  const field = (name: string): string | undefined =>
    new RegExp(`${name}="([^"]*)"`, 'i').exec(challenge)?.[1] ??
    new RegExp(`${name}=([^",\\s]+)`, 'i').exec(challenge)?.[1];
  const realm = field('realm') ?? '';
  const nonce = field('nonce') ?? '';
  const qop = field('qop')?.split(',')[0]?.trim();
  const ha1 = md5(`${credentials.username}:${realm}:${credentials.password}`);
  const ha2 = md5(`DESCRIBE:${uri}`);
  if (qop === 'auth') {
    const cnonce = randomBytes(8).toString('hex');
    const nc = '00000001';
    const response = md5(`${ha1}:${nonce}:${nc}:${cnonce}:auth:${ha2}`);
    return (
      `Digest username="${credentials.username}", realm="${realm}", nonce="${nonce}", uri="${uri}", ` +
      `response="${response}", qop=auth, nc=${nc}, cnonce="${cnonce}", algorithm=MD5`
    );
  }
  const response = md5(`${ha1}:${nonce}:${ha2}`);
  return `Digest username="${credentials.username}", realm="${realm}", nonce="${nonce}", uri="${uri}", response="${response}", algorithm=MD5`;
}

export async function describeStatus(
  host: string,
  path: string,
  {
    port = RTSP_PORT,
    timeoutMs = DESCRIBE_TIMEOUT_MS,
    credentials,
    failure,
  }: {
    port?: number;
    timeoutMs?: number;
    /**
     * When given and the server answers 401, the challenge is ANSWERED (Basic or Digest, per what
     * the server asks) on a second connection, and the authenticated status is what comes back —
     * so `200` means "served AND these credentials work", where the plain probe's 401 only means
     * "served and protected". This is what makes a device-reported URL's embedded pair verifiable:
     * hardware proved the record can carry a previous cycle's credentials for a stream that is
     * otherwise perfectly alive.
     */
    credentials?: RtspCredentials;
    failure?: (why: string) => void;
  } = {},
): Promise<number | undefined> {
  const first = await describeOnce(host, path, { port, timeoutMs, failure });
  if (first.status !== 401 || !credentials) return first.status;
  const authorization = authorizationFor(first.challenge, credentials, `rtsp://${host}:${port}${path}`);
  if (!authorization) return first.status;
  const second = await describeOnce(host, path, { port, timeoutMs, authorization, failure });
  return second.status;
}

/** A status the device gave that means "this path is served". `401` is served AND protected. */
export function isServed(status: number | undefined): boolean {
  return status === 200 || status === 401;
}

/**
 * Find the path this device actually serves, by asking it.
 *
 * Returns `undefined` when nothing answered — an unpublished camera, a stale LAN address, or a model
 * whose path is not in the list. Every one of those is a reason to fall back to the HLS path rather
 * than to hand Homey a URL that will not play.
 */
export async function discoverPath(
  host: string,
  {
    candidates = CANDIDATE_PATHS,
    port = RTSP_PORT,
    timeoutMs = DESCRIBE_TIMEOUT_MS,
    probe = describeStatus,
  }: {
    candidates?: readonly string[];
    port?: number;
    timeoutMs?: number;
    probe?: typeof describeStatus;
  } = {},
): Promise<DiscoveryResult> {
  const tried: [string, number | undefined, string?][] = [];
  for (const path of candidates) {
    let why: string | undefined;
    const status = await probe(host, path, { port, timeoutMs, failure: (w) => (why = w) });
    tried.push([path, status, why]);
    if (isServed(status)) return { path, tried };
  }
  return { tried };
}

/** What discovery found, and what it asked to find it. */
export interface DiscoveryResult {
  /** The path the device serves, absent when none of the candidates was. */
  path?: string;
  /** Every candidate, what it answered, and — where nothing answered — why the probe failed. */
  tried: readonly (readonly [string, number | undefined, string?])[];
}

/**
 * Why discovery failed, in words a log line can carry.
 *
 * The distinction that matters: **nothing answered** means no RTSP server is listening — the publish
 * did not take, or it serves on another port — and widening the path list cannot help. **Answers, but
 * not on these paths** means the server is there and the candidate list is simply wrong for this
 * model, which is a list this app can fix. "None of the known paths" said neither.
 */
export function whyNoPath(tried: DiscoveryResult['tried'], host?: string, port: number = RTSP_PORT): string {
  const where = host ? `${host}:${port}` : `port ${port}`;
  const answered = tried.filter(([, status]) => status !== undefined);
  if (answered.length === 0) {
    // The socket's failure code is the diagnosis: ECONNREFUSED = the host is reachable and no
    // server listens; a timeout or EHOSTUNREACH = no route from THIS host, whatever a phone on
    // another network segment sees.
    const reasons = [...new Set(tried.map(([, , why]) => why).filter(Boolean))].join('; ');
    return `nothing answered RTSP at ${where} (${reasons || 'no answer'}; tried ${tried.map(([p]) => p).join(', ')})`;
  }
  const detail = answered.map(([path, status]) => `${path} → ${status}`).join(', ');
  return `an RTSP server at ${where} answered, but serves none of the paths this app knows: ${detail}`;
}

/**
 * Assemble the URL Homey plays.
 *
 * Credentials go in the URL because that is the only place Homey's video handle takes them — it is
 * given a URL and nothing else. They are still a LAN secret in a LAN URL, never persisted anywhere
 * this app serves.
 */
export function rtspUrl(
  host: string,
  path: string,
  credentials?: RtspCredentials,
  port: number = RTSP_PORT,
): string {
  const auth = credentials
    ? `${encodeURIComponent(credentials.username)}:${encodeURIComponent(credentials.password)}@`
    : '';
  return `rtsp://${auth}${host}:${port}${path}`;
}

/** `rtsp://user:pass@…` with the secret taken out, for a log line. */
export function redactUrl(url: string): string {
  return url.replace(/\/\/[^@/]*@/, '//***@');
}

/**
 * One still, straight off the RTSP stream, with `ffmpeg`.
 *
 * This is the cheap snapshot: the camera is already publishing for the live tile, so there is no P2P
 * session to open, no keyframe to wait for and no decoder in this process — `ffmpeg` connects,
 * takes one frame and leaves. It is also the only path that handles every profile, which the
 * in-process decoder does not.
 *
 * `-rtsp_transport tcp` because UDP through a Homey's network stack loses packets and a partial
 * keyframe decodes to a smeared picture rather than an error.
 */
export async function grabStill(
  ffmpegPath: string,
  url: string,
  { timeoutMs = 20_000 }: { timeoutMs?: number } = {},
): Promise<Buffer> {
  const { spawn } = await import('node:child_process');
  return await new Promise<Buffer>((resolve, reject) => {
    const child = spawn(
      ffmpegPath,
      [
        '-loglevel', 'error',
        '-rtsp_transport', 'tcp',
        '-i', url,
        '-frames:v', '1',
        '-f', 'image2',
        '-c:v', 'mjpeg',
        'pipe:1',
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );

    const out: Buffer[] = [];
    let err = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`ffmpeg did not answer within ${timeoutMs} ms`));
    }, timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => {
      // Bounded: a failing RTSP connection can produce a lot of this, and it only exists to explain
      // a non-zero exit.
      if (err.length < 2000) err += chunk.toString();
    });
    child.on('error', (cause) => {
      clearTimeout(timer);
      reject(cause);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const jpeg = Buffer.concat(out);
      if (code === 0 && jpeg.length > 0) return resolve(jpeg);
      reject(new Error(`ffmpeg exited ${code}${err ? `: ${err.trim()}` : ''} for ${redactUrl(url)}`));
    });
  });
}
