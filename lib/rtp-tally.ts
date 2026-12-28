/**
 * What the media on an RTSP-over-TCP connection consisted of, counted from packet headers alone.
 *
 * "The station sent 2.5 MB" does not say whether a player could show any of it. A player starts
 * drawing at the first keyframe it can decode, which needs the parameter sets ahead of it — from the
 * SDP's `a=fmtp`, or in the stream — and a payload that is the codec the SDP named. Each of those is
 * visible in the first bytes of an RTP payload, so they are counted here without a frame being
 * reassembled or kept.
 */

import { codedGeometry } from '@mega-yfue/eufy-sdk';

/** One `m=` section of an SDP: its media type, and each payload type's `a=rtpmap` and `a=fmtp`. */
export interface SdpSection {
  media: string;
  /** The payload types the `m=` line lists, in its order. */
  payloads: string[];
  rtpmap: Map<string, string>;
  fmtp: Map<string, string>;
  /** The section's `a=control`: the track's URL, or its path within the stream's. */
  control?: string;
}

/** The `m=` sections of an SDP, in order. */
export function sdpSections(sdp: string): SdpSection[] {
  const sections: SdpSection[] = [];
  let section: SdpSection | undefined;
  for (const line of sdp.split(/\r?\n/)) {
    const m = /^m=(\S+) \S+ \S+ (.+)$/.exec(line);
    if (m) {
      section = { media: m[1] ?? '', payloads: (m[2] ?? '').trim().split(/\s+/), rtpmap: new Map(), fmtp: new Map() };
      sections.push(section);
      continue;
    }
    const control = /^a=control:(\S+)/.exec(line)?.[1];
    if (section && control) section.control = control;
    const attribute = /^a=(rtpmap|fmtp):(\S+) (.+)$/.exec(line);
    if (section && attribute) section[attribute[1] as 'rtpmap' | 'fmtp'].set(attribute[2] ?? '', (attribute[3] ?? '').trim());
  }
  return sections;
}

/** What one NAL is to a player: a parameter set, a keyframe, another picture, or none of those. */
type NalKind = 'vps' | 'sps' | 'pps' | 'keyframe' | 'picture' | undefined;

/** The kind of an H.264 NAL unit type. */
function h264Kind(type: number): NalKind {
  if (type === 7) return 'sps';
  if (type === 8) return 'pps';
  if (type === 5) return 'keyframe';
  if (type === 1) return 'picture';
  return undefined;
}

/** The kind of an H.265 NAL unit type; IDR and CRA pictures (16–21) are keyframes. */
function h265Kind(type: number): NalKind {
  if (type === 32) return 'vps';
  if (type === 33) return 'sps';
  if (type === 34) return 'pps';
  if (type >= 16 && type <= 21) return 'keyframe';
  if (type <= 9) return 'picture';
  return undefined;
}

/**
 * The NAL kinds an H.264 RTP payload (RFC 6184) opens: a single NAL, each NAL of a STAP-A (24), or
 * the NAL a FU-A (28) starts. A fragment that continues a NAL opens none.
 */
function h264Kinds(payload: Buffer): NalKind[] {
  const type = (payload[0] ?? 0) & 0x1f;
  if (type === 28) return (payload[1] ?? 0) & 0x80 ? [h264Kind((payload[1] ?? 0) & 0x1f)] : [];
  if (type !== 24) return [h264Kind(type)];
  const kinds: NalKind[] = [];
  for (let at = 1; at + 2 < payload.length; at += 2 + payload.readUInt16BE(at)) kinds.push(h264Kind((payload[at + 2] ?? 0) & 0x1f));
  return kinds;
}

/**
 * The NAL kinds an H.265 RTP payload (RFC 7798) opens: a single NAL, each NAL of an aggregation
 * packet (48), or the NAL a fragmentation unit (49) starts.
 */
function h265Kinds(payload: Buffer): NalKind[] {
  const type = ((payload[0] ?? 0) >> 1) & 0x3f;
  if (type === 49) return (payload[2] ?? 0) & 0x80 ? [h265Kind((payload[2] ?? 0) & 0x3f)] : [];
  if (type !== 48) return [h265Kind(type)];
  const kinds: NalKind[] = [];
  for (let at = 2; at + 2 < payload.length; at += 2 + payload.readUInt16BE(at)) kinds.push(h265Kind(((payload[at + 2] ?? 0) >> 1) & 0x3f));
  return kinds;
}

/**
 * The SPS an H.264 RTP payload opens, on its own or as the start of a FU-A, up to any start code: a
 * HomeBase sends the whole keyframe behind it as one unit.
 *
 * shortcut: an SPS inside a STAP-A is not read; add it when a station that aggregates needs it.
 */
function h264Sps(payload: Buffer): Buffer | undefined {
  const type = (payload[0] ?? 0) & 0x1f;
  const fragment = type === 28 && ((payload[1] ?? 0) & 0x9f) === 0x87;
  if (type !== 7 && !fragment) return undefined;
  const sps = fragment ? Buffer.concat([Buffer.from([((payload[0] ?? 0) & 0xe0) | 7]), payload.subarray(2)]) : payload;
  const code = sps.indexOf('\0\0\x01', 0, 'latin1');
  let end = code < 0 ? sps.length : code;
  if (code >= 0) while (sps[end - 1] === 0) end--;
  return sps.subarray(0, Math.min(end, SPS_MAX));
}

/** The most of an SPS that is kept; the picture's size and timing are in its first few dozen bytes. */
const SPS_MAX = 64;

/** What one interleaved channel carried. */
interface ChannelTally {
  payloadType: number;
  packets: number;
  bytes: number;
  /** The first two bytes of the first payload, as hex. */
  first?: string;
  kinds: Record<Exclude<NalKind, undefined>, number>;
  /** Each different H.264 SPS in the stream, as base64, with when it first came. */
  sps: Map<string, number>;
  /** The last video packet's RTP sequence number and timestamp, and when it came. */
  last?: { sequence: number; timestamp: number; atMs: number };
  /** Packets the sequence numbers skip. */
  missing: number;
  /** The smallest and largest step forward between two pictures' timestamps, and how many went back. */
  steps?: { min: number; max: number };
  backwards: number;
  /** The longest time between two packets, in ms. */
  silence: number;
  /** When the first keyframe started, in ms on the clock {@link MediaTally.packet} is given. */
  keyframeAt?: number;
}

/** Compare one packet's sequence number, timestamp and arrival with those of the packet before it. */
function timePacket(tally: ChannelTally, sequence: number, timestamp: number, atMs: number): void {
  const { last } = tally;
  tally.last = { sequence, timestamp, atMs };
  if (!last) return;
  const skipped = (sequence - last.sequence - 1) & 0xffff;
  if (skipped < 0x8000) tally.missing += skipped;
  tally.silence = Math.max(tally.silence, atMs - last.atMs);
  const step = (timestamp - last.timestamp) | 0;
  if (step < 0) tally.backwards++;
  if (step > 0) tally.steps = { min: Math.min(step, tally.steps?.min ?? step), max: Math.max(step, tally.steps?.max ?? step) };
}

/** Counts the RTP packets of one connection per interleaved channel. See the module doc. */
export class MediaTally {
  private readonly channels = new Map<number, ChannelTally>();
  private readonly encodings = new Map<number, { media: string; encoding: string }>();
  private size?: string;

  /** `onSize` is told the H.264 picture's size when the stream starts and each time it changes. */
  constructor(private readonly onSize?: (width: number, height: number) => void) {}

  /** Learn which payload type is which encoding from the SDP the station answered with. */
  describe(sdp: string): void {
    for (const section of sdpSections(sdp))
      for (const [payload, encoding] of section.rtpmap) this.encodings.set(Number(payload), { media: section.media, encoding });
  }

  /**
   * Count one interleaved frame from its start: the 4-byte `$` header and as much of the RTP packet
   * as arrived with it. `atMs` is how long the connection has been open.
   *
   * RTCP (packet types 200–204) is not counted. A payload whose start did not arrive with the header
   * is counted as a packet and not classified.
   */
  packet(start: Buffer, atMs: number): void {
    if (start.length < 6 || (start[4] ?? 0) >> 6 !== 2) return;
    const second = start[5] ?? 0;
    if (second >= 200 && second <= 204) return;
    const channel = start[1] ?? 0;
    const tally = this.channels.get(channel) ?? {
      payloadType: second & 0x7f,
      packets: 0,
      bytes: 0,
      kinds: { vps: 0, sps: 0, pps: 0, keyframe: 0, picture: 0 },
      sps: new Map<string, number>(),
      missing: 0,
      backwards: 0,
      silence: 0,
    };
    this.channels.set(channel, tally);
    tally.packets++;
    tally.bytes += start.readUInt16BE(2);
    // A HomeBase sends the audio on the video's channel, with a sequence and a clock of its own.
    const video = this.encodings.get(second & 0x7f)?.media === 'video';
    if (video) tally.payloadType = second & 0x7f;
    if (video && start.length >= 12) timePacket(tally, start.readUInt16BE(6), start.readUInt32BE(8), atMs);
    let at = 4 + 12 + 4 * ((start[4] ?? 0) & 0x0f);
    if ((start[4] ?? 0) & 0x10) at = at + 4 <= start.length ? at + 4 + 4 * start.readUInt16BE(at + 2) : start.length;
    const payload = start.subarray(Math.min(at, start.length), 4 + start.readUInt16BE(2));
    if (payload.length < 3) return;
    tally.first ??= payload.subarray(0, 2).toString('hex');
    const encoding = this.encodings.get(second & 0x7f)?.encoding ?? '';
    const kinds = /^H264\//i.test(encoding) ? h264Kinds(payload) : /^H265\//i.test(encoding) ? h265Kinds(payload) : [];
    const sps = /^H264\//i.test(encoding) ? h264Sps(payload) : undefined;
    if (sps && this.onSize) this.measure(sps, this.onSize);
    if (sps && !tally.sps.has(sps.toString('base64'))) tally.sps.set(sps.toString('base64'), atMs);
    for (const kind of kinds) {
      if (!kind) continue;
      tally.kinds[kind]++;
      if (kind === 'keyframe') tally.keyframeAt ??= atMs;
    }
  }

  private measure(sps: Buffer, onSize: (width: number, height: number) => void): void {
    const size = codedGeometry({ codec: 'h264', sps: [sps], pps: [], vps: [] });
    if (!size || `${size.width}×${size.height}` === this.size) return;
    this.size = `${size.width}×${size.height}`;
    onSize(size.width, size.height);
  }

  /**
   * One entry per channel that carried RTP, or `undefined` when none did: the encoding its payload
   * type maps to, packets and bytes, the first payload's two opening bytes — and for H.264 and H.265
   * the parameter sets, keyframes and other pictures that started, with when the first keyframe did.
   * Then how the stream was timed: packets missing, the steps between timestamps, the longest silence.
   * For H.264 also each different SPS: it holds the picture's real size, which can differ from the SDP's.
   *
   * `6742`/`6764` opens an H.264 SPS and `4001` an H.265 VPS, so the opening bytes tell a payload of
   * one codec labelled as the other.
   */
  summary(): string | undefined {
    if (!this.channels.size) return undefined;
    return [...this.channels]
      .sort(([a], [b]) => a - b)
      .map(([channel, t]) => {
        const named = this.encodings.get(t.payloadType);
        const label = named ? `${named.media} ${named.encoding}` : `payload ${t.payloadType}`;
        const parts = [`${t.packets} packets`, `${t.bytes} B`, `first payload opens ${t.first ?? 'unread'}`];
        if (named && /^H26[45]\//i.test(named.encoding)) {
          const k = t.kinds;
          if (/^H265\//i.test(named.encoding)) parts.push(`${k.vps} VPS`);
          parts.push(`${k.sps} SPS`, `${k.pps} PPS`);
          parts.push(t.keyframeAt === undefined ? 'no keyframe' : `${k.keyframe} keyframe(s), the first after ${t.keyframeAt} ms`);
          parts.push(`${k.picture} other picture(s)`);
          const steps = t.steps ? `${t.steps.min}–${t.steps.max}` : 'none';
          parts.push(`${t.missing} packet(s) missing`, `timestamp steps ${steps}, ${t.backwards} backwards`, `longest silence ${t.silence} ms`);
          if (t.sps.size) parts.push(`SPS in the stream ${[...t.sps].map(([sps, atMs]) => `${sps} from ${atMs} ms`).join(' then ')}`);
        }
        return `channel ${channel} ${label}: ${parts.join(', ')}`;
      })
      .join('; ');
  }
}
