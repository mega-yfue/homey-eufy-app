/**
 * Repacks an H.264 keyframe that a station sends as one NAL unit into the NAL units it consists of.
 *
 * A HomeBase fragments a whole keyframe access unit — SPS, PPS and picture, Annex-B start codes still
 * between them — as if it were a single NAL of the SPS's type. RFC 6184 carries each NAL on its own, so
 * a player reading by the RFC finds no keyframe in the stream. go2rtc splits such a unit itself, but a
 * view that joins halfway through one is handed the rest of the picture as an SPS (seen in 1.9.9).
 *
 * Works on whole interleaved frames (`$`, channel, length, RTP packet). Everything it does not
 * recognise is passed on as it came.
 */

import { sdpSections } from './rtp-tally.js';

const FU_A = 28;
const SPS = 7;
/** The largest RTP payload written; a station's own packets are about this size. */
const MAX_PAYLOAD = 1400;
/** A unit held longer than this is not a keyframe; it is passed on as it came. */
const MAX_UNIT = 4 * 1024 * 1024;

/** The NAL units between Annex-B start codes, without the zeros that lead a start code. */
function splitUnits(unit: Buffer): Buffer[] {
  const units: Buffer[] = [];
  let from = 0;
  while (from < unit.length) {
    const code = unit.indexOf('\0\0\x01', from, 'latin1');
    let end = code < 0 ? unit.length : code;
    if (code >= 0) while (end > from && unit[end - 1] === 0) end--;
    if (end > from) units.push(unit.subarray(from, end));
    if (code < 0) break;
    from = code + 3;
  }
  return units;
}

/** One NAL as RTP payloads: itself where it fits, FU-A fragments where it does not. */
function payloadsOf(nal: Buffer): Buffer[] {
  if (nal.length <= MAX_PAYLOAD) return [nal];
  const header = nal[0] ?? 0;
  const payloads: Buffer[] = [];
  for (let at = 1; at < nal.length; at += MAX_PAYLOAD - 2) {
    const part = nal.subarray(at, at + MAX_PAYLOAD - 2);
    const flags = (at === 1 ? 0x80 : 0) | (at + part.length === nal.length ? 0x40 : 0);
    payloads.push(Buffer.concat([Buffer.from([(header & 0xe0) | FU_A, flags | (header & 0x1f)]), part]));
  }
  return payloads;
}

/** Repacks the H.264 video of one connection. See the module doc. */
export class H264Repack {
  private readonly payloadTypes = new Set<number>();
  /** The frames of the unit being collected, as they came, and its bytes so far. */
  private held: Buffer[] = [];
  private unit: Buffer[] = [];
  private size = 0;
  /** How far the sequence numbers written run ahead of the station's: a repacked unit takes more or fewer packets. */
  private ahead = 0;

  constructor(private readonly onRepacked?: () => void) {}

  /** Learn from the SDP which payload types are H.264. Until then every frame is passed on. */
  describe(sdp: string): void {
    for (const section of sdpSections(sdp))
      for (const [payload, encoding] of section.rtpmap) if (/^H264\//i.test(encoding)) this.payloadTypes.add(Number(payload));
  }

  /** The frames to send for one whole frame received; none while a unit is being collected. */
  frame(frame: Buffer): Buffer[] {
    const first = frame[4] ?? 0;
    const second = frame[5] ?? 0;
    if (frame.length < 18 || first >> 6 !== 2 || (second >= 200 && second <= 204) || !this.payloadTypes.has(second & 0x7f)) return [frame];
    const at = 16 + 4 * (first & 0x0f);
    const flags = frame[at + 1] ?? 0;
    // Padding or a header extension would have to be re-made; no station is known to send either.
    const plain = (first & 0x30) === 0 && frame.length > at + 2;
    const fragment = plain && ((frame[at] ?? 0) & 0x1f) === FU_A && (flags & 0x1f) === SPS;
    const starts = (flags & 0x80) !== 0;
    if (!fragment || starts === this.held.length > 0) return [...this.giveUp(), this.renumber(frame)];

    if (starts) this.unit.push(Buffer.from([((frame[at] ?? 0) & 0xe0) | SPS]));
    this.held.push(frame);
    this.unit.push(frame.subarray(at + 2));
    this.size += frame.length;
    if (this.size > MAX_UNIT) return this.giveUp();
    if (!(flags & 0x40)) return [];

    const nals = splitUnits(Buffer.concat(this.unit));
    if (nals.length < 2) return this.giveUp();
    const head = this.held[0] ?? frame;
    const marker = second & 0x80;
    const payloads = nals.flatMap(payloadsOf);
    const sequence = head.readUInt16BE(6) + this.ahead;
    this.ahead += payloads.length - this.held.length;
    this.clear();
    this.onRepacked?.();
    return payloads.map((payload, i) => {
      const header = Buffer.from(head.subarray(0, at));
      header.writeUInt16BE(at - 4 + payload.length, 2);
      header[5] = (second & 0x7f) | (i === payloads.length - 1 ? marker : 0);
      header.writeUInt16BE((sequence + i) & 0xffff, 6);
      return Buffer.concat([header, payload]);
    });
  }

  /** The frames held for a unit that turned out not to be one to repack, as they came. */
  private giveUp(): Buffer[] {
    const frames = this.held.map((frame) => this.renumber(frame));
    this.clear();
    return frames;
  }

  private clear(): void {
    this.held = [];
    this.unit = [];
    this.size = 0;
  }

  private renumber(frame: Buffer): Buffer {
    if (this.ahead === 0) return frame;
    const copy = Buffer.from(frame);
    copy.writeUInt16BE((frame.readUInt16BE(6) + this.ahead) & 0xffff, 6);
    return copy;
  }
}
