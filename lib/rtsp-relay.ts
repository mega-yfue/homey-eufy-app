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
 * It moves bytes and does not decode them; the one thing it rewrites is how a keyframe is split into
 * packets, where the station does that in a way players trip over (see `lib/h264-repack.ts`).
 *
 * Where the station's URL carries credentials, the relay is also the one that authenticates: it asks a viewer for the pair of an address it handed out (Basic),
 * then drops that `Authorization` and answers the
 * station's `401` challenge itself with the credentials of the URL served most recently. A station
 * regenerates its credentials each time it is published again, and a viewer keeps the address it was
 * given, so a viewer reconnecting after the station's stream was restarted still gets in. Media
 * (interleaved `$` frames) is otherwise forwarded untouched; only the RTSP text messages are read. Streams apply
 * their own backpressure, so a slow viewer never becomes this app's memory. Bound to loopback, since
 * Homey's player runs on the same host (measured for the local-video path, `lib/live-egress.ts`).
 */

import { createServer, connect, type Server, type Socket } from 'node:net';
import type { AddressInfo } from 'node:net';
import { RTSP_PORT, authorizationFor, redactUrl, type RtspCredentials } from './rtsp.js';
import { H264Repack } from './h264-repack.js';
import { MediaTally, sdpSections } from './rtp-tally.js';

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

/** How long a station that was streaming may send nothing before {@link StationEnd} `stream-stalled`. */
const STALL_MS = 3_000;

/**
 * How the station ended what this relay forwards.
 *
 * - `stream-ended`: it reset a connection it had been streaming media on.
 * - `not-serving`: it answered a request with `404`, so the publication's path is not served.
 * - `stream-stalled`: it stopped sending on a connection it had been streaming media on, while the
 *   viewer was reading. The connection stays open; a viewer's player notices the same silence only
 *   later, and then reconnects.
 * - `picture-grew`: it sends a picture above 1080p on a stream it announced as smaller. Reported before
 *   that picture reaches the viewer, once per connection; the stream itself goes on.
 */
export type StationEnd = 'stream-ended' | 'not-serving' | 'stream-stalled' | 'picture-grew';

/** The highest H.264 level (times ten) a 1080p stream uses; a HomeBase's 4K is 5.1. */
const LEVEL_1080P = 42;

/** The H.264 level an SDP announces in its parameter sets, or `undefined` when it carries none. */
function announcedLevel(sdp: string): number | undefined {
  const sps = /sprop-parameter-sets=([^,;\s]+)/i.exec(sdp)?.[1];
  return sps ? Buffer.from(sps, 'base64')[3] : undefined;
}

export interface RtspRelayOptions {
  log?: (...args: unknown[]) => void;
  /** Told whenever the number of open viewer connections changes. */
  onViewers?: (count: number) => void;
  /** Told when the station ends the stream rather than a viewer leaving it. See {@link StationEnd}. */
  onStationEnded?: (why: StationEnd) => void;
  /** How long a streaming station may be silent before `stream-stalled`. Defaults to {@link STALL_MS}. */
  stallMs?: number;
}

/** The longest RTSP text message head waited for. Anything longer is forwarded as it arrives. */
const MAX_HEAD = 16 * 1024;

const NO_BYTES = Buffer.alloc(0);

/**
 * How much of an interleaved frame a splitter's `onFrameStart` is given: the `$` header, an RTP header
 * with its extension, and an aggregation packet's parameter sets fit well within it.
 */
const FRAME_START = 256;

/** `$`, channel, 16-bit length, and the most that length can say. */
const FRAME_MAX = 4 + 0xffff;

/**
 * One direction of an RTSP-over-TCP connection, split into what it carries: interleaved frames
 * (`$`, channel, 16-bit length, payload), handed on as they arrive, and whole text messages (head
 * through `\r\n\r\n`, then `Content-Length` bytes of body). Bytes that are neither within
 * {@link MAX_HEAD} are handed on as frames.
 *
 * `onFrameStart` is given each interleaved frame from its `$`: the whole frame, or its first
 * `startBytes` bytes where it is longer. A splitter with one waits for those bytes before it hands the
 * frame on, so with {@link FRAME_MAX} `onFrame` gets whole frames only.
 */
class RtspSplitter {
  private pending: Buffer = NO_BYTES;
  private frameLeft = 0;

  constructor(
    private readonly onFrame: (bytes: Buffer) => void,
    private readonly onMessage: (head: string, body: Buffer) => void,
    private readonly onFrameStart?: (start: Buffer) => void,
    private readonly startBytes = FRAME_START,
  ) {}

  push(chunk: Buffer): void {
    let data = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk;
    this.pending = NO_BYTES;
    while (data.length) {
      if (this.frameLeft > 0) {
        const n = Math.min(this.frameLeft, data.length);
        this.onFrame(data.subarray(0, n));
        this.frameLeft -= n;
        data = data.subarray(n);
        continue;
      }
      if (data[0] === 0x24) {
        if (data.length < 4) break;
        const length = 4 + data.readUInt16BE(2);
        if (this.onFrameStart) {
          const start = Math.min(length, this.startBytes);
          if (data.length < start) break;
          this.onFrameStart(data.subarray(0, start));
        }
        this.frameLeft = length;
        continue;
      }
      const end = data.indexOf('\r\n\r\n');
      if (end < 0) {
        if (data.length > MAX_HEAD) {
          this.onFrame(data);
          data = NO_BYTES;
        }
        break;
      }
      const head = data.subarray(0, end + 4).toString('latin1');
      const length = Number(/^content-length:\s*(\d+)/im.exec(head)?.[1] ?? 0);
      if (data.length < end + 4 + length) break;
      this.onMessage(head, data.subarray(end + 4, end + 4 + length));
      data = data.subarray(end + 4 + length);
    }
    if (data.length) this.pending = Buffer.from(data);
  }
}

/**
 * The media an SDP offers, one entry per `m=` section: its media type and the encoding the section's
 * first payload type maps to in its `a=rtpmap` (`video H264/90000`, `audio MPEG4-GENERIC/16000/1`), or
 * the bare payload type where no `a=rtpmap` names it. A video section's `a=fmtp` follows in brackets:
 * it is where the profile and any out-of-band parameter sets are declared. Ends in `no audio` when no
 * section is audio.
 */
export function sdpTracks(sdp: string): string {
  const tracks = sdpSections(sdp).map((section) => {
    const payload = section.payloads[0] ?? '';
    const fmtp = section.media === 'video' ? section.fmtp.get(payload) : undefined;
    return `${section.media} ${section.rtpmap.get(payload) ?? `payload ${payload}`}${fmtp ? ` [${fmtp}]` : ''}`;
  });
  if (!tracks.some((t) => t.startsWith('audio '))) tracks.push('no audio');
  return tracks.join(', ');
}

/** A message head's `CSeq`, which pairs a response with its request. */
function cseqOf(head: string): string | undefined {
  return /^cseq:\s*(\S+)/im.exec(head)?.[1];
}

/** The challenge a `401` head offers, preferring Digest — eufy's default — over Basic. */
function challengeOf(head: string): string | undefined {
  const offered = [...head.matchAll(/^www-authenticate:\s*(.+?)\r?$/gim)].map((m) => m[1] ?? '');
  return offered.find((c) => /^digest/i.test(c)) ?? offered[0];
}

/** Write one RTSP text message, unless `sink` is already gone. */
function write(sink: Socket, head: string, body: Buffer): void {
  if (!sink.destroyed) sink.write(body.length ? Buffer.concat([Buffer.from(head, 'latin1'), body]) : Buffer.from(head, 'latin1'));
}

/** Read `source` through `splitter`, holding it while `sink` is full. */
function feed(source: Socket, sink: Socket, splitter: RtspSplitter): void {
  source.on('data', (chunk: Buffer) => {
    splitter.push(chunk);
    if (sink.writableNeedDrain) {
      source.pause();
      sink.once('drain', () => source.resume());
    }
  });
  source.on('end', () => sink.end());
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
  private target?: { host: string; port: number; credentials?: RtspCredentials };
  private readonly viewers = new Set<Socket>();

  /** One per open connection: logs what its media has consisted of so far. */
  private readonly reports = new Set<() => void>();

  /**
   * Every credential pair a served URL has carried, as a Basic token. A viewer must present one: the
   * relay signs for the station, so without this any process on the host that found the port had the
   * camera. Kept across {@link serve} calls because a viewer keeps the first address it was given.
   */
  private readonly handedOut = new Set<string>();

  /**
   * While set, the relay is holding: each new viewer is kept here, unread and not yet connected to the
   * station, with the listener that forgets it if it leaves first. See {@link hold}.
   */
  private held?: Map<Socket, () => void>;

  constructor(private readonly opts: RtspRelayOptions = {}) {}

  private log(...args: unknown[]): void {
    this.opts.log?.('[relay]', ...args);
  }

  /**
   * The relay's address for a station URL: same credentials and path, host and port replaced by this
   * relay's. Later connections go to the host and port of the URL given most recently, authenticated
   * with its credentials; the port stays the same for as long as the relay listens.
   *
   * Logs what each open connection has carried so far: a view that joins a stream Homey already pulls
   * opens no connection here, and a diagnostic report sent while it plays has no leave record.
   */
  async serve(stationUrl: string): Promise<string> {
    for (const report of this.reports) report();
    const u = new URL(stationUrl);
    const credentials = u.username
      ? { username: decodeURIComponent(u.username), password: decodeURIComponent(u.password) }
      : undefined;
    this.target = { host: u.hostname, port: u.port ? Number(u.port) : RTSP_PORT, ...(credentials ? { credentials } : {}) };
    if (credentials) this.handedOut.add(Buffer.from(`${credentials.username}:${credentials.password}`).toString('base64'));
    const port = await this.listen();
    this.releaseHeld();
    u.hostname = '127.0.0.1';
    u.port = String(port);
    return u.toString();
  }

  /** Whether a viewer is connected right now. */
  get watching(): boolean {
    return this.viewers.size > 0;
  }

  /**
   * Drop every viewer connection, keep listening, and hold each viewer that connects from now until
   * the next {@link serve}.
   *
   * A held viewer counts as watching and is not read, so its first request waits in its socket rather
   * than reaching a station that is not serving yet; {@link serve} connects it to the station it names,
   * and {@link close} drops it. A dropped connection is closed as a viewer leaving and is not reported
   * to {@link RtspRelayOptions.onStationEnded}.
   */
  hold(): void {
    this.held ??= new Map();
    for (const socket of [...this.viewers]) if (!this.held.has(socket)) socket.destroy();
  }

  /** Stop holding, and connect every viewer held meanwhile to the current station. */
  private releaseHeld(): void {
    const held = this.held;
    this.held = undefined;
    if (!held) return;
    for (const [viewer, forget] of held) {
      viewer.off('close', forget);
      if (!viewer.destroyed) this.forward(viewer);
    }
  }

  /** Stop listening and drop every viewer. */
  async close(): Promise<void> {
    this.held = undefined;
    this.handedOut.clear();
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
      server.listen(0, '0.0.0.0', () => {
        this.server = server;
        const port = (server.address() as AddressInfo).port;
        this.log(`listening on port ${port}`);
        resolve(port);
      });
    });
    return this.listening;
  }

  /** Count a new viewer, and forward it — or keep it unread while the relay is holding. */
  private accept(viewer: Socket): void {
    if (!this.target) return void viewer.destroy();
    viewer.setNoDelay(true);
    this.viewers.add(viewer);
    this.opts.onViewers?.(this.viewers.size);
    const held = this.held;
    if (!held) {
      this.log(`viewer connected (${this.viewers.size} open)`);
      this.forward(viewer);
      return;
    }
    this.log(`viewer connected (${this.viewers.size} open); held until the stream is published again`);
    viewer.pause();
    const forget = (): void => {
      held.delete(viewer);
      if (!this.viewers.delete(viewer)) return;
      this.log(`viewer left (${this.viewers.size} open) while held`);
      this.opts.onViewers?.(this.viewers.size);
    };
    held.set(viewer, forget);
    viewer.on('close', forget).on('error', () => viewer.destroy());
  }

  /**
   * Connect a counted viewer to the current station and forward it both ways, counting it for exactly
   * as long as either side is open.
   *
   * Observes without touching the stream: the leave record names the side that ended the connection
   * and its error, each side's opening line (see {@link openingLine}), the bytes moved each way, and
   * how long the connection lasted. A session that showed nothing and one that played differ in the
   * bytes the station sent; a refused session differs in the station's status line.
   *
   * A connection the station ended is also reported to {@link RtspRelayOptions.onStationEnded}: a
   * station that resets a stream it was serving, or answers `404`, is not serving the path any more,
   * and a viewer reconnecting to it is answered the same way until it is published again.
   *
   * A station that falls silent on a connection it had been streaming media on, for
   * {@link RtspRelayOptions.stallMs} while the viewer is reading, is reported as `stream-stalled`, and
   * again each further {@link RtspRelayOptions.stallMs} it stays silent: a listener that could not act on
   * the first report (a restart refused as too soon) is asked again rather than left on a dead stream.
   *
   * The first SDP the station answers with is logged as the tracks it offers (see {@link sdpTracks}),
   * and the leave record is followed by what the media consisted of (see {@link MediaTally}). Both are
   * read from the station's bytes beside the forwarding, as the station sent them.
   */
  private forward(viewer: Socket): void {
    const target = this.target;
    if (!target) return void viewer.destroy();
    const station = connect(target.port, target.host);
    station.setNoDelay(true);
    const openedAt = Date.now();
    let lastFromStation = openedAt;
    const stallMs = this.opts.stallMs ?? STALL_MS;
    let stallReportedAt = 0;
    const bytes: Record<Side, number> = { viewer: 0, station: 0 };
    const opening: Partial<Record<Side, string>> = {};
    const observe = (side: Side) => (chunk: Buffer) => {
      if (bytes[side] === 0) opening[side] = openingLine(chunk);
      bytes[side] += chunk.length;
    };
    viewer.on('data', observe('viewer'));
    station.on('data', observe('station'));
    station.on('data', () => (lastFromStation = Date.now()));
    let described = false;
    const tally = new MediaTally();
    let announced: number | undefined;
    let grew = false;
    const observed = new RtspSplitter(
      () => undefined,
      (head, body) => {
        if (described || !/^content-type:\s*application\/sdp/im.test(head)) return;
        described = true;
        const sdp = body.toString('latin1');
        tally.describe(sdp);
        announced = announcedLevel(sdp);
        this.log(`the station offers ${sdpTracks(sdp)}`);
      },
      (start) => {
        tally.packet(start, Date.now() - openedAt);
        const level = tally.spsLevel ?? 0;
        if (grew || announced === undefined || level <= Math.max(announced, LEVEL_1080P)) return;
        grew = true;
        this.log(`the station announced H.264 level ${announced / 10} and sends ${level / 10}: a larger picture than 1080p`);
        this.opts.onStationEnded?.('picture-grew');
      },
    );
    station.on('data', (chunk: Buffer) => observed.push(chunk));
    const report = (): void => {
      const media = tally.summary();
      if (media) this.log(`the open connection has carried, in ${Date.now() - openedAt} ms, ${media}`);
    };
    this.reports.add(report);
    const watchdog = setInterval(
      () => {
        if (bytes.station <= STREAMED_BYTES || viewer.writableNeedDrain) return;
        if (Date.now() - Math.max(lastFromStation, stallReportedAt) < stallMs) return;
        if (!stallReportedAt) this.log(`the station sent nothing for ${stallMs} ms on a stream it was serving`);
        stallReportedAt = Date.now();
        this.opts.onStationEnded?.('stream-stalled');
      },
      Math.max(100, Math.floor(stallMs / 3)),
    );
    watchdog.unref?.();
    let closed = false;
    const close = (side: Side, err?: Error) => {
      if (closed) return;
      closed = true;
      clearInterval(watchdog);
      this.reports.delete(report);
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
      const media = tally.summary();
      if (media) this.log(`that connection carried ${media}`);
      this.opts.onViewers?.(this.viewers.size);
      const why = stationEnd(side, err, opening.station, bytes.station);
      if (why) this.opts.onStationEnded?.(why);
    };
    viewer.on('error', (err) => close('viewer', err)).on('close', () => close('viewer'));
    station.on('error', (err) => close('station', err)).on('close', () => close('station'));
    if (target.credentials) {
      this.authenticate(viewer, station, target.credentials);
    } else {
      viewer.pipe(station);
      feed(station, viewer, this.toViewer(viewer, (head, body) => write(viewer, head, body)));
    }
    viewer.resume();
  }

  /**
   * The station's side of one connection: media goes to the viewer with its keyframes repacked (see
   * {@link H264Repack}), text messages go to `onMessage`.
   */
  private toViewer(viewer: Socket, onMessage: (head: string, body: Buffer) => void): RtspSplitter {
    const said = new Set<string>();
    const once = (line: string): void => {
      if (!said.has(line)) this.log(line);
      said.add(line);
    };
    const repack = new H264Repack(
      () => once('the station sends each keyframe as one SPS unit; repacking them for the player'),
      (why) => once(`the station sent an SPS in fragments that could not be repacked: ${why}`),
    );
    return new RtspSplitter(
      (bytes) => {
        if (viewer.destroyed) return;
        for (const frame of bytes[0] === 0x24 ? repack.frame(bytes) : [bytes]) viewer.write(frame);
      },
      (head, body) => {
        if (/^content-type:\s*application\/sdp/im.test(head)) repack.describe(body.toString('latin1'));
        onMessage(head, body);
      },
      () => undefined,
      FRAME_MAX,
    );
  }

  /**
   * Forward one connection both ways, answering the station's challenges with `credentials`.
   *
   * A viewer's own `Authorization` is checked against the pairs this relay handed out, then dropped:
   * the credentials it holds are those of the URL it was given, which a station published again since
   * no longer accepts. Once the station has issued a
   * challenge, every request is signed for it; a `401` to a request not yet signed is answered by
   * sending that request again, signed, and is not passed to the viewer. A second `401` to the same
   * request is passed on.
   */
  private authenticate(viewer: Socket, station: Socket, credentials: RtspCredentials): void {
    let challenge: string | undefined;
    // Per connection, not per request: a player's keepalive in the middle of a stream need not carry
    // the pair again, and a 401 to it reads to the player as the stream having failed.
    let admitted = false;
    const requests = new Map<string, { head: string; body: Buffer; answered: boolean }>();
    const signed = (head: string): string => {
      const line = /^(\S+) (\S+) RTSP\/\d\.\d\r\n/.exec(head);
      const authorization =
        challenge && line ? authorizationFor(challenge, credentials, line[2] ?? '', line[1] ?? '') : undefined;
      return authorization ? head.replace('\r\n', `\r\nAuthorization: ${authorization}\r\n`) : head;
    };
    const fromViewer = new RtspSplitter(
      (bytes) => {
        if (!station.destroyed) station.write(bytes);
      },
      (head, body) => {
        // The relay's own door, before the station's: the pair of an address this relay handed out.
        const given = /^authorization:\s*basic\s+(\S+)/im.exec(head)?.[1];
        if (!admitted && (!given || !this.handedOut.has(given))) {
          const cseq = cseqOf(head);
          return write(
            viewer,
            `RTSP/1.0 401 Unauthorized\r\n${cseq ? `CSeq: ${cseq}\r\n` : ''}WWW-Authenticate: Basic realm="homey"\r\n\r\n`,
            NO_BYTES,
          );
        }
        admitted = true;
        // Only the RTSP connection is relayed, so a player that asks for UDP is told to ask for TCP.
        if (/^SETUP /.test(head) && !/^transport:.*RTP\/AVP\/TCP/im.test(head)) {
          return write(viewer, `RTSP/1.0 461 Unsupported Transport\r\nCSeq: ${cseqOf(head) ?? 0}\r\n\r\n`, NO_BYTES);
        }
        const bare = head.replace(/^authorization:.*\r\n/gim, '');
        const cseq = cseqOf(bare);
        if (cseq) requests.set(cseq, { head: bare, body, answered: challenge !== undefined });
        write(station, signed(bare), body);
      },
    );
    const fromStation = this.toViewer(viewer, (head, body) => {
      const cseq = cseqOf(head);
      const request = cseq ? requests.get(cseq) : undefined;
      if (request && !request.answered && /^RTSP\/\d\.\d 401\b/.test(head)) {
        const offered = challengeOf(head);
        if (offered) {
          challenge = offered;
          request.answered = true;
          write(station, signed(request.head), request.body);
          return;
        }
      }
      if (cseq) requests.delete(cseq);
      write(viewer, head, body);
    });
    feed(viewer, station, fromViewer);
    feed(station, viewer, fromStation);
  }
}
