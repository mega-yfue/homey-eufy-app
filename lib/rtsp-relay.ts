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
 * It moves bytes and nothing else — no parse, no decode, no rewrite. RTSP over TCP carries its media
 * interleaved on the same connection, so piping both directions is the whole protocol; streams apply
 * their own backpressure, so a slow viewer never becomes this app's memory. Bound to loopback, since
 * Homey's player runs on the same host (measured for the local-video path, `lib/live-egress.ts`).
 */

import { createServer, connect, type Server, type Socket } from 'node:net';
import type { AddressInfo } from 'node:net';
import { RTSP_PORT } from './rtsp.js';

export interface RtspRelayOptions {
  log?: (...args: unknown[]) => void;
  /** Told whenever the number of open viewer connections changes. */
  onViewers?: (count: number) => void;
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

  /** Pipe one viewer to the station, counting it for exactly as long as either side is open. */
  private accept(viewer: Socket): void {
    const target = this.target;
    if (!target) return void viewer.destroy();
    const station = connect(target.port, target.host);
    viewer.setNoDelay(true);
    station.setNoDelay(true);
    this.viewers.add(viewer);
    this.log(`viewer connected (${this.viewers.size} open)`);
    this.opts.onViewers?.(this.viewers.size);
    let closed = false;
    const close = (err?: Error) => {
      if (closed) return;
      closed = true;
      viewer.destroy();
      station.destroy();
      this.viewers.delete(viewer);
      this.log(`viewer left (${this.viewers.size} open)${err ? `: ${err.message}` : ''}`);
      this.opts.onViewers?.(this.viewers.size);
    };
    viewer.on('error', close).on('close', () => close());
    station.on('error', close).on('close', () => close());
    viewer.pipe(station);
    station.pipe(viewer);
  }
}
