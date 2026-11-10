/**
 * A loopback TCP relay in front of a station's RTSP server, so this app can SEE a viewer.
 *
 * Homey's player (go2rtc) asks a registered video for its URL once, then holds its own connection to
 * whatever that URL names for as long as anybody is watching. Pointed straight at the station, nothing
 * in this app can observe that connection: the station serves several sessions at once and its
 * `DESCRIBE` answer is the same with or without one, and on Homey 13.5.1 go2rtc's API is reachable
 * neither on TCP 1984 nor on its Unix socket. So a publication cut off the stream it was serving after
 * its idle window, mid-view.
 *
 * Registering this relay's address instead puts that connection where the app can count it: an open
 * socket here IS a viewer, and {@link RtspRelay.watching} is the evidence the idle sweep withdraws on.
 *
 * It moves bytes and nothing else — no decode, no rewrite. It reads each side's opening line and counts
 * the bytes for the record a leaving viewer logs, and nothing it reads changes what it forwards. RTSP
 * over TCP carries its media interleaved on the same connection, so piping both directions is the
 * whole protocol; streams apply their own backpressure, so a slow viewer never becomes this app's
 * memory. Bound to loopback, since Homey's player runs on the same host (measured for the local-video
 * path, `lib/live-egress.ts`).
 */

import { createServer, connect, type Server, type Socket } from 'node:net';
import type { AddressInfo } from 'node:net';
import { RTSP_PORT, redactUrl } from './rtsp.js';

/** Which end of a relayed connection something happened on. */
type Side = 'viewer' | 'station';

/** The longest opening line a leave record carries. RTSP request and status lines are far shorter. */
const OPENING_LINE_MAX = 160;

/**
 * The first line of a connection's first chunk, plus a request's `Require:` header, as printable text
 * with any URL credentials redacted — or `undefined` when the chunk carries no text line.
 *
 * Both ends of an RTSP connection open in text: a request line (`DESCRIBE rtsp://… RTSP/1.0`) from the
 * viewer, a status line (`RTSP/1.0 200 OK`) from the station. Interleaved media follows as `$`-framed
 * binary, so only the first chunk is read.
 */
function openingLine(chunk: Buffer): string | undefined {
  const text = chunk.subarray(0, 1024).toString('latin1');
  const lines = text.split('\r\n');
  const first = lines[0]?.replace(/[^\x20-\x7e]/g, '').trim();
  if (!first) return undefined;
  const require = lines.find((l) => /^require:/i.test(l))?.replace(/[^\x20-\x7e]/g, '').trim();
  const line = redactUrl(require ? `${first} | ${require}` : first);
  return line.length > OPENING_LINE_MAX ? `${line.slice(0, OPENING_LINE_MAX)}…` : line;
}

/**
 * More than the text exchange that opens an RTSP session ever moves — so a station that has sent this
 * much on a connection was streaming media on it.
 */
const STREAMED_BYTES = 64 * 1024;

/**
 * How the station ended what this relay forwards.
 *
 * - `stream-ended`: it reset a connection it had been streaming media on.
 * - `not-serving`: it answered a request with `404`, so the publication's path is not served.
 */
export type StationEnd = 'stream-ended' | 'not-serving';

export interface RtspRelayOptions {
  log?: (...args: unknown[]) => void;
  /** Told whenever the number of open viewer connections changes. */
  onViewers?: (count: number) => void;
  /** Told when the station ends the stream rather than a viewer leaving it. See {@link StationEnd}. */
  onStationEnded?: (why: StationEnd) => void;
}

/** What a closed connection says about the station's stream, or `undefined` where it says nothing. */
function stationEnd(side: Side, err: Error | undefined, status: string | undefined, down: number): StationEnd | undefined {
  if (side !== 'station') return undefined;
  if (status && /^RTSP\/\d\.\d 404\b/.test(status)) return 'not-serving';
  if (err && down > STREAMED_BYTES) return 'stream-ended';
  return undefined;
}

/** One relay per camera: its own port, so a viewer's request URL never has to be rewritten. */
export class RtspRelay {
  private server?: Server;
  private listening?: Promise<number>;
  private target?: { host: string; port: number };
  private readonly viewers = new Set<Socket>();

  constructor(private readonly opts: RtspRelayOptions = {}) {}

  private log(...args: unknown[]): void {
    this.opts.log?.('[relay]', ...args);
  }

  /**
   * The relay's address for a station URL: same credentials and path, host and port replaced by this
   * relay's. Later connections are piped to the host and port of the URL given most recently.
   */
  async serve(stationUrl: string): Promise<string> {
    const u = new URL(stationUrl);
    this.target = { host: u.hostname, port: u.port ? Number(u.port) : RTSP_PORT };
    const port = await this.listen();
    u.hostname = '127.0.0.1';
    u.port = String(port);
    return u.toString();
  }

  /** Whether a viewer is connected right now. */
  get watching(): boolean {
    return this.viewers.size > 0;
  }

  /** Stop listening and drop every viewer. */
  async close(): Promise<void> {
    for (const socket of this.viewers) socket.destroy();
    this.viewers.clear();
    const server = this.server;
    this.server = undefined;
    this.listening = undefined;
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private listen(): Promise<number> {
    this.listening ??= new Promise<number>((resolve, reject) => {
      const server = createServer((socket) => this.accept(socket));
      server.once('error', (err) => {
        this.listening = undefined;
        reject(err);
      });
      server.listen(0, '127.0.0.1', () => {
        this.server = server;
        const port = (server.address() as AddressInfo).port;
        this.log(`listening on 127.0.0.1:${port}`);
        resolve(port);
      });
    });
    return this.listening;
  }

  /**
   * Pipe one viewer to the station, counting it for exactly as long as either side is open.
   *
   * Observes without touching the stream: the leave record names the side that ended the connection
   * and its error, each side's opening line (see {@link openingLine}), the bytes moved each way, and
   * how long the connection lasted. A session that showed nothing and one that played differ in the
   * bytes the station sent; a refused session differs in the station's status line.
   *
   * A connection the station ended is also reported to {@link RtspRelayOptions.onStationEnded}: a
   * station that resets a stream it was serving, or answers `404`, is not serving the path any more,
   * and a viewer reconnecting to it is answered the same way until it is published again.
   */
  private accept(viewer: Socket): void {
    const target = this.target;
    if (!target) return void viewer.destroy();
    const station = connect(target.port, target.host);
    viewer.setNoDelay(true);
    station.setNoDelay(true);
    this.viewers.add(viewer);
    this.log(`viewer connected (${this.viewers.size} open)`);
    this.opts.onViewers?.(this.viewers.size);
    const openedAt = Date.now();
    const bytes: Record<Side, number> = { viewer: 0, station: 0 };
    const opening: Partial<Record<Side, string>> = {};
    const observe = (side: Side) => (chunk: Buffer) => {
      if (bytes[side] === 0) opening[side] = openingLine(chunk);
      bytes[side] += chunk.length;
    };
    viewer.on('data', observe('viewer'));
    station.on('data', observe('station'));
    let closed = false;
    const close = (side: Side, err?: Error) => {
      if (closed) return;
      closed = true;
      viewer.destroy();
      station.destroy();
      this.viewers.delete(viewer);
      const ended = `${side} ${err ? err.message : 'closed'}`;
      const asked = opening.viewer ? `asked "${opening.viewer}"` : 'asked nothing';
      const answered = opening.station ? `answered "${opening.station}"` : 'answered nothing';
      this.log(
        `viewer left (${this.viewers.size} open): ${ended}; ${asked}, ${answered}; ` +
          `${bytes.viewer} B up, ${bytes.station} B down in ${Date.now() - openedAt} ms`,
      );
      this.opts.onViewers?.(this.viewers.size);
      const why = stationEnd(side, err, opening.station, bytes.station);
      if (why) this.opts.onStationEnded?.(why);
    };
    viewer.on('error', (err) => close('viewer', err)).on('close', () => close('viewer'));
    station.on('error', (err) => close('station', err)).on('close', () => close('station'));
    viewer.pipe(station);
    station.pipe(viewer);
  }
}
