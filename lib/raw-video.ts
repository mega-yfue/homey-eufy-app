/**
 * A camera's RTSP stream as plain H.264 or H.265 over HTTP, for Homey's player (go2rtc) to read.
 *
 * go2rtc takes a stream's parameter sets and timing from the RTSP session, and a HomeBase announces
 * parameter sets it then does not use. From a plain stream it reads both from the video itself.
 * The HTTP response also outlives the RTSP session behind it: when the camera ends that session, the
 * next one continues in the same response, so the player does not have to reconnect.
 *
 * Only the video track is played; Homey's proxy cannot pass on the AAC a eufy camera sends.
 */

import { createServer, type Server, type ServerResponse } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { randomUUID } from 'node:crypto';
import { describeAccessUnit } from './annexb.js';
import { FRAME_MAX, RtspSplitter } from './rtsp-relay.js';
import { sdpSections, type SdpSection } from './rtp-tally.js';

const START_CODE = Buffer.from([0, 0, 0, 1]);

export type RawCodec = 'h264' | 'h265';

/**
 * How a codec's NAL units travel in RTP (RFC 6184, RFC 7798): where a header keeps its type, how long it is,
 * and the types of an aggregation and of a fragment. `first` is the parameter set go2rtc knows the codec by.
 * `kept` is what a decoder needs: slices, keyframes and parameter sets. SEI and delimiters only confuse
 * go2rtc's framing.
 */
const FORMATS = {
  h264: { type: (b: number): number => b & 0x1f, header: 1, aggregate: 24, fragment: 28, first: 7, kept: (t: number): boolean => [1, 5, 7, 8].includes(t) },
  h265: { type: (b: number): number => (b >> 1) & 0x3f, header: 2, aggregate: 48, fragment: 49, first: 32, kept: (t: number): boolean => t <= 9 || (t >= 16 && t <= 21) || (t >= 32 && t <= 34) },
};

/**
 * The least time between two pictures written. go2rtc stamps a picture with the moment it reads it, so
 * pictures a station sends in one burst would otherwise share a timestamp, and a player drops all but one.
 */
const SPACING_MS = 10;
/** A longer step between two camera timestamps is a new session's clock, not a pause in the video. */
const STEP_MAX_MS = 1000;
/**
 * How far behind the camera the video may stay. Pictures come in bursts with up to a second and more
 * between them; the lag one pause leaves is what hides the next. Beyond this, it plays 10% faster.
 */
const LAG_MS = 1000;
/** A gap between two pictures written that a viewer sees as a hitch. */
const HITCH_MS = 250;
/** How soon a session the station ended is opened again. */
const RECONNECT_MS = 500;
/** Sessions in a row without a picture before the player is let go. */
const MAX_BARREN = 10;
/** A session silent for this long is opened again. Longer than a camera takes to be published again. */
const SILENT_MS = 20_000;
/** An RTSP session times out after 60 s without a request, by default. */
const KEEPALIVE_MS = 25_000;

const codecOf = (video: SdpSection): RawCodec | undefined =>
  /^(H26[45])\//i.exec(video.rtpmap.get(video.payloads[0] ?? '') ?? '')?.[1]?.toLowerCase() as RawCodec | undefined;

/** The codec of a stream's video, H.264 where the SDP lists no video. `undefined` is one this module cannot serve. */
export function rawCodec(sdp: string): RawCodec | undefined {
  const video = sdpSections(sdp).find((s) => s.media === 'video');
  return video ? codecOf(video) : 'h264';
}

/**
 * The RTP payload of one interleaved frame (`$`, channel, length, RTP packet), or `undefined` where it
 * is not RTP. A header extension and padding are left out: neither describes the picture.
 */
function rtpPayload(frame: Buffer): Buffer | undefined {
  const first = frame[4] ?? 0;
  const second = frame[5] ?? 0;
  if (frame.length < 17 || first >> 6 !== 2 || (second >= 200 && second <= 204)) return undefined;
  const fixed = 16 + 4 * (first & 0x0f);
  const at = first & 0x10 && frame.length >= fixed + 4 ? fixed + 4 + 4 * frame.readUInt16BE(fixed + 2) : fixed;
  return frame.subarray(at, first & 0x20 ? frame.length - (frame[frame.length - 1] ?? 0) : frame.length);
}

/**
 * Collects the RTP packets of a video track into pictures, as Annex B. Starts at the first keyframe.
 *
 * A HomeBase sends a keyframe's SPS, PPS and picture as one fragmented unit of the SPS's type, with the
 * start codes still between them. Written behind a start code of its own, that already is Annex B.
 * The pictures between keyframes can come the same way behind an SEI: the SEI is left out, the picture is not.
 */
export class AnnexB {
  private units: Buffer[] = [];
  private fragments?: Buffer[];
  private timestamp?: number;
  private started = false;
  private readonly format: (typeof FORMATS)[RawCodec];

  constructor(private readonly onPicture: (picture: Buffer, timestamp: number) => void, codec: RawCodec = 'h264') {
    this.format = FORMATS[codec];
  }

  /** One whole interleaved frame of the track. */
  packet(frame: Buffer): void {
    const payload = rtpPayload(frame);
    if (!payload?.length) return;
    const timestamp = frame.readUInt32BE(8);
    if (timestamp !== this.timestamp) this.flush();
    this.timestamp = timestamp;
    const { type: typeOf, header, aggregate, fragment } = this.format;
    const type = typeOf(payload[0] ?? 0);
    if (type === fragment) this.fragment(payload);
    else if (type === aggregate) {
      for (let at = header; at + 2 < payload.length; at += 2 + payload.readUInt16BE(at)) this.unit(payload.subarray(at + 2, at + 2 + payload.readUInt16BE(at)));
    } else this.unit(payload);
    if ((frame[5] ?? 0) & 0x80) this.flush();
  }

  private fragment(payload: Buffer): void {
    const { header } = this.format;
    const flags = payload[header] ?? 0;
    const first = payload[0] ?? 0;
    if (flags & 0x80) {
      this.fragments = [header === 1 ? Buffer.from([(first & 0xe0) | (flags & 0x1f)]) : Buffer.from([(first & 0x81) | ((flags & 0x3f) << 1), payload[1] ?? 0])];
    }
    if (!this.fragments) return;
    this.fragments.push(payload.subarray(header + 1));
    if (!(flags & 0x40)) return;
    this.unit(Buffer.concat(this.fragments));
    this.fragments = undefined;
  }

  private unit(nal: Buffer): void {
    const type = this.format.type(nal[0] ?? 0);
    this.started ||= type === this.format.first;
    if (this.format.kept(type)) {
      if (this.started) this.units.push(START_CODE, nal);
      return;
    }
    const code = nal.indexOf('\0\0\x01', 0, 'latin1');
    if (code >= 0) this.unit(nal.subarray(code + 3));
  }

  private flush(): void {
    if (this.units.length) this.onPicture(Buffer.concat(this.units), this.timestamp ?? 0);
    this.units = [];
  }
}

/**
 * Play the video track at `source` over one RTSP-over-TCP connection. `onClose` is told once, with
 * why, however it ends; destroying the returned socket ends it.
 */
function play(source: string, onPicture: (picture: Buffer, timestamp: number) => void, onClose: (why: string) => void, silentMs: number): Socket {
  const u = new URL(source);
  const basic = u.username
    ? `Authorization: Basic ${Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString('base64')}\r\n`
    : '';
  u.username = u.password = '';
  let base = u.href;
  let session = '';
  let sequence = 0;
  let asked = '';
  let why = 'the station closed the connection';
  let keepalive: NodeJS.Timeout | undefined;
  const socket = connect(Number(u.port), u.hostname);
  const ask = (method: string, url: string, headers = ''): void => {
    asked = method;
    socket.write(`${method} ${url} RTSP/1.0\r\nCSeq: ${++sequence}\r\nUser-Agent: homey-eufy\r\n${basic}${session}${headers}\r\n`);
  };
  const fail = (reason: string): void => {
    why = reason;
    socket.destroy();
  };
  let pictures: AnnexB | undefined;
  const splitter = new RtspSplitter(
    (frame) => {
      if (frame[0] === 0x24 && frame[1] === 0) pictures?.packet(frame);
    },
    (head, body) => {
      const status = /^RTSP\/\d\.\d (\d+.*)/.exec(head)?.[1];
      // A keepalive's answer changes nothing, whatever it says; the station ends a session it is done with.
      if (!status || asked === 'OPTIONS') return;
      if (!status.startsWith('200')) return fail(`the station answered ${asked} with ${status.trim()}`);
      if (asked === 'DESCRIBE') {
        base = /^content-base:\s*(\S+)/im.exec(head)?.[1] ?? base;
        const video = sdpSections(body.toString('latin1')).find((s) => s.media === 'video');
        const codec = video && codecOf(video);
        if (!codec) return fail('the station offers no H.264 or H.265 video');
        pictures = new AnnexB(onPicture, codec);
        const control = video.control ?? '';
        const track = control.includes('://') ? control : `${base}${base.endsWith('/') || control.startsWith('/') ? '' : '/'}${control}`;
        ask('SETUP', track, 'Transport: RTP/AVP/TCP;unicast;interleaved=0-1\r\n');
      } else if (asked === 'SETUP') {
        const id = /^session:\s*([^;\s]+)/im.exec(head)?.[1];
        if (id) session = `Session: ${id}\r\n`;
        ask('PLAY', base);
        keepalive = setInterval(() => ask('OPTIONS', base), KEEPALIVE_MS);
      }
    },
    () => undefined,
    FRAME_MAX,
  );
  socket.setNoDelay(true);
  socket.setTimeout(silentMs, () => fail(`nothing was read for ${silentMs / 1000} s`));
  socket.on('connect', () => ask('DESCRIBE', base, 'Accept: application/sdp\r\n'));
  socket.on('data', (chunk: Buffer) => splitter.push(chunk));
  socket.on('error', (err) => (why = err.message));
  socket.on('close', () => {
    clearInterval(keepalive);
    onClose(why);
  });
  return socket;
}

/** One per camera. The LAN can reach it, for a viewer Homey's proxy fails; the unguessable path is the only secret. */
export class RawVideo {
  private server?: Server;
  private listening?: Promise<number>;
  private source?: string;
  private codec: RawCodec = 'h264';
  private readonly path = `/${randomUUID()}`;
  private readonly viewers = new Set<ServerResponse>();

  constructor(
    private readonly log: (...args: unknown[]) => void = () => {},
    private readonly silentMs = SILENT_MS,
    /** Told the codec of the stream each time a player connects. */
    private readonly onCodec: (codec: RawCodec) => void = () => {},
  ) {}

  /** The address that serves the video at `source`, an RTSP URL. Later sessions play the source given last. */
  async serve(source: string, codec: RawCodec = 'h264'): Promise<string> {
    this.source = source;
    this.codec = codec;
    this.listening ??= this.listen();
    return `http://127.0.0.1:${await this.listening}${this.path}`;
  }

  /** Whether a player is connected right now, also while no session is open behind it. */
  get watching(): boolean {
    return this.viewers.size > 0;
  }

  /** Stop listening and end every player's response. */
  async close(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    this.listening = undefined;
    for (const viewer of this.viewers) viewer.destroy();
    this.viewers.clear();
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private listen(): Promise<number> {
    return new Promise<number>((resolve, reject) => {
      const server = createServer((req, res) => {
        if (req.url !== this.path) return void res.writeHead(404).end();
        res.writeHead(200, { 'content-type': `video/${this.codec.toUpperCase()}`, 'cache-control': 'no-store', connection: 'close' });
        res.flushHeaders();
        this.stream(res, req.socket.remoteAddress === req.socket.localAddress ? 'this Homey' : 'the network');
        this.onCodec(this.codec);
      });
      server.once('error', (err) => {
        this.listening = undefined;
        reject(err);
      });
      server.listen(0, '0.0.0.0', () => {
        this.server = server;
        resolve((server.address() as AddressInfo).port);
      });
    });
  }

  /** Write the camera's pictures to one player, opening session after session until it leaves. */
  private stream(res: ServerResponse, from: string): void {
    const openedAt = Date.now();
    this.viewers.add(res);
    res.socket?.setNoDelay(true);
    this.log(`[raw] player connected from ${from}, for ${this.codec} (${this.viewers.size} open)`);
    const queue: { picture: Buffer; timestamp: number }[] = [];
    let session: Socket | undefined;
    let timer: NodeJS.Timeout | undefined;
    let retry: NodeJS.Timeout | undefined;
    let pictures = 0;
    let sessions = 0;
    let barren = 0;
    let lastAt = openedAt;
    let longest = 0;
    let hitches = 0;
    let due = 0;
    let written = 0;
    /** Time the next picture by the camera's clock: go2rtc stamps it with the moment it is written. */
    const schedule = (): void => {
      const [next] = queue;
      if (timer || !next) return;
      const ms = (from: number, to: number): number => ((to - from) | 0) / 90;
      let step = ms(written, next.timestamp);
      if (step < SPACING_MS || step > STEP_MAX_MS) step = SPACING_MS;
      if (ms(next.timestamp, queue[queue.length - 1]!.timestamp) > LAG_MS) step *= 0.9;
      const now = Date.now();
      due = Math.max(now, due + step);
      timer = setTimeout(pump, due - now);
    };
    const pump = (): void => {
      timer = undefined;
      const { picture, timestamp } = queue.shift()!;
      written = timestamp;
      const now = Date.now();
      if (pictures++) {
        longest = Math.max(longest, now - lastAt);
        if (now - lastAt > HITCH_MS) hitches++;
      }
      lastAt = now;
      schedule();
      if (res.write(picture)) return;
      // The camera is held back rather than queued here, so a slow player never becomes this app's memory.
      session?.pause();
      if (!res.listenerCount('drain')) res.once('drain', () => session?.resume());
    };
    const open = (): void => {
      let first = true;
      sessions++;
      session = play(
        this.source ?? '',
        (picture, timestamp) => {
          if (first) this.log(`[raw] session ${sessions}: first picture ${Date.now() - lastAt} ms after ${pictures ? 'the last one' : 'the player connected'}: ${describeAccessUnit(picture)}`);
          first = false;
          barren = 0;
          queue.push({ picture, timestamp });
          schedule();
        },
        (why) => {
          if (!this.viewers.has(res)) return;
          // A player that still has not read what it was sent is gone; another session would only pile up behind it.
          const kept = !res.writableNeedDrain && (!first || ++barren < MAX_BARREN);
          this.log(`[raw] session ${sessions} ended: ${why}; the player is ${kept ? 'kept' : 'let go'}`);
          if (!kept) return void res.destroy();
          retry = setTimeout(open, RECONNECT_MS);
        },
        this.silentMs,
      );
    };
    res.on('error', () => res.destroy());
    res.on('close', () => {
      this.viewers.delete(res);
      clearTimeout(timer);
      clearTimeout(retry);
      session?.destroy();
      this.log(
        `[raw] player left (${this.viewers.size} open) after ${Math.round((Date.now() - openedAt) / 1000)} s: ` +
          `${pictures} picture(s) in ${sessions} session(s), longest gap ${longest} ms, ${hitches} over ${HITCH_MS} ms`,
      );
    });
    open();
  }
}
