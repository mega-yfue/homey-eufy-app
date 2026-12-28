/**
 * eufy's own RTSP server — verifying a device-reported URL before Homey is given it.
 *
 * A eufy camera can publish its stream over plain RTSP on the local network: the station serves it
 * for a HomeBase-attached camera, the camera itself when standalone. It is the only live path, and a
 * short one: the fragments never enter this process, so there is no muxer, no P2P session and no
 * rolling window of 1080p video resident on a memory-constrained Homey. Homey's player pulls straight
 * from the station.
 *
 * The URL — host, path, and the credentials the device enforces — comes from the device itself: the
 * SDK's P2P device-URL read, with the cloud record as a fallback (see `app.ts reportedRtspUrlFor`).
 * The app never assembles one or imposes its own credentials, so a stream a NAS/NVR already publishes
 * is left untouched.
 *
 * What lives here is the PROOF: {@link describeStatus} sends a real RTSP `DESCRIBE` against the device
 * and answers whether the URL actually serves — `200` (served, and these credentials authenticate),
 * `401` (served but a different pair), `404`/silence (nothing there) — so nothing is handed to Homey
 * that the device has not answered on. Plus {@link reportedRtspUrl}, which mines a device-reported URL
 * out of a cloud record, and {@link redactUrl} for logging.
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
    body = false,
  }: { port?: number; timeoutMs?: number; authorization?: string; failure?: (why: string) => void; body?: boolean } = {},
): Promise<{ status?: number; challenge?: string; sdp?: string }> {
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
      resolve({ status: Number(status[1]), challenge, sdp: received.split('\r\n\r\n').slice(1).join('\r\n\r\n') });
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
      const head = received.indexOf('\r\n\r\n');
      if (head < 0) return;
      const length = body ? Number(/^content-length:\s*(\d+)/im.exec(received.slice(0, head))?.[1] ?? 0) : 0;
      if (received.length >= head + 4 + length) finish();
    });

    socket.on('error', (err) => finish((err as NodeJS.ErrnoException).code ?? err.message));
    socket.on('close', () => finish('closed without answering'));
  });
}

/**
 * The Authorization header answering a 401 challenge for a `method` on `uri`, or `undefined` for a
 * challenge this cannot answer.
 *
 * Digest is RFC 2617 MD5 (with and without `qop=auth`) — eufy's own default scheme, so a
 * credential CHECK has to speak it even though this app requests Basic for its own publications: a
 * device-reported URL's embedded pair can only be verified against whatever the device enforces.
 */
export function authorizationFor(
  challenge: string | undefined,
  credentials: RtspCredentials,
  uri: string,
  method = 'DESCRIBE',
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
  const ha2 = md5(`${method}:${uri}`);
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

/** The SDP of the stream at `url`, asked for with the credentials in it; `undefined` when it does not answer with one. */
export async function describeSdp(url: string): Promise<string | undefined> {
  const u = new URL(url);
  const port = u.port ? Number(u.port) : RTSP_PORT;
  const path = `${u.pathname}${u.search}`;
  const first = await describeOnce(u.hostname, path, { port, body: true });
  if (first.status !== 401) return first.sdp || undefined;
  const credentials = { username: decodeURIComponent(u.username), password: decodeURIComponent(u.password) };
  const authorization = authorizationFor(first.challenge, credentials, `rtsp://${u.hostname}:${port}${path}`);
  const second = await describeOnce(u.hostname, path, { port, authorization, body: true });
  return (second.status === 200 && second.sdp) || undefined;
}

/** `rtsp://user:pass@…` with the secret taken out, for a log line. */
export function redactUrl(url: string): string {
  return url.replace(/\/\/[^@/]*@/, '//***@');
}

/**
 * The RTSP URL a device reports in its cloud record — host, path, AND the credentials it enforces
 * right now — or `undefined`.
 *
 * This is the ONLY non-destructive source for a camera someone else (an NVR, the vendor app) already
 * publishes: the app reads the pair the device already carries rather than writing its own over it. The
 * device volunteers the URL in a param value; the freshest one wins, since the embedded credentials
 * regenerate whenever publication is toggled and a stale copy serves the previous pair.
 */
export function reportedRtspUrl(raw: unknown): string | undefined {
  const rec = raw as
    | {
        params?: Array<{ param_value?: unknown; update_time?: unknown }> | Record<number | string, string>;
        paramUpdatedAt?: Record<number | string, number>;
      }
    | undefined;
  const entries: Array<{ value: unknown; ts: number }> = Array.isArray(rec?.params)
    ? rec.params.map((p) => ({ value: p?.param_value, ts: typeof p?.update_time === 'number' ? p.update_time : 0 }))
    : Object.entries(rec?.params ?? {}).map(([id, value]) => ({ value, ts: rec?.paramUpdatedAt?.[id] ?? 0 }));
  let best: { url: string; ts: number } | undefined;
  for (const { value, ts } of entries) {
    if (typeof value !== 'string' || !value.includes('rtsp://')) continue;
    const m = /rtsp:\/\/[^\s"'\\,}]+/.exec(value);
    if (m && (!best || ts > best.ts)) best = { url: m[0], ts };
  }
  return best?.url;
}
