/**
 * What a camera's keyframe says about how it was encoded.
 *
 * One question hangs on this: whether a pure-JS/WASM decoder could replace `ffmpeg` for the on-demand
 * Snapshot image (see lib/ffmpeg.ts, and [04 · Media](../docs/plan/04-media.md)). It turns on two
 * facts, and the SDK answers neither — it parses parameter sets only to re-prepend them, and never
 * looks inside:
 *
 *   1. **H.264 or H.265.** The small decoders are H.264-only; HEVC needs a second, larger one.
 *   2. **Which profile, and CABAC or CAVLC.** The two candidate small decoders — Broadway.js and
 *      h264bsd — are BASELINE ONLY, and Baseline has no CABAC. A High-profile CABAC stream rules both
 *      out and leaves openh264-class (~1-3 MB) or ffmpeg.wasm (~30 MB).
 *
 * The parsing lives here rather than in the tool that runs it, so it is typechecked and can be tested
 * against known parameter sets instead of only against whatever camera someone happened to point at.
 */

/** H.264 `profile_idc` → the name a decoder's documentation uses. */
const H264_PROFILES: Readonly<Record<number, string>> = {
  66: 'Baseline',
  77: 'Main',
  88: 'Extended',
  100: 'High',
  110: 'High 10',
  122: 'High 4:2:2',
  244: 'High 4:4:4 Predictive',
};

/** H.265 `general_profile_idc` → its name. */
const H265_PROFILES: Readonly<Record<number, string>> = {
  1: 'Main',
  2: 'Main 10',
  3: 'Main Still Picture',
};

/** Split an Annex-B buffer into NAL bodies, dropping the 3- or 4-byte start codes. */
function nalUnits(buf: Buffer): Buffer[] {
  const out: Buffer[] = [];
  let start = -1;
  for (let i = 0; i + 2 < buf.length; i++) {
    if (buf[i] !== 0 || buf[i + 1] !== 0) continue;
    const len = buf[i + 2] === 1 ? 3 : buf[i + 2] === 0 && buf[i + 3] === 1 ? 4 : 0;
    if (!len) continue;
    if (start >= 0) out.push(buf.subarray(start, i));
    start = i + len;
    i += len - 1;
  }
  if (start >= 0) out.push(buf.subarray(start));
  return out;
}

/**
 * Remove emulation-prevention bytes (`00 00 03` → `00 00`).
 *
 * The bitstream a parser reads is not the bytes on the wire: the encoder inserts a `03` wherever two
 * zero bytes would otherwise look like a start code. Reading `profile_idc` off the raw bytes happens
 * to work — it sits before any run of zeroes could occur — but the PPS bits do not, and a parser that
 * gets this wrong reports a plausible wrong answer rather than failing.
 */
export function unescape(nal: Buffer): Buffer {
  const out: number[] = [];
  for (let i = 0; i < nal.length; i++) {
    if (i >= 2 && nal[i] === 3 && nal[i - 1] === 0 && nal[i - 2] === 0) continue;
    out.push(nal[i]!);
  }
  return Buffer.from(out);
}

/** A bit reader over an escaped-then-unescaped NAL body, for the exp-Golomb fields. */
class Bits {
  private pos = 0;
  constructor(private readonly buf: Buffer) {}
  bit(): number {
    const byte = this.buf[this.pos >> 3] ?? 0;
    const value = (byte >> (7 - (this.pos & 7))) & 1;
    this.pos++;
    return value;
  }
  /** Unsigned exp-Golomb, `ue(v)`. */
  ue(): number {
    let zeros = 0;
    while (this.pos < this.buf.length * 8 && this.bit() === 0) zeros++;
    let value = 1;
    for (let i = 0; i < zeros; i++) value = (value << 1) | this.bit();
    return value - 1;
  }
}

/** What a keyframe's parameter sets say about how it was encoded. */
export interface Encoding {
  codec: 'h264' | 'h265';
  profile: string;
  /** H.264 only: `level_idc / 10` — 4.0, 5.1, … */
  level?: string;
  /** H.264 only: CABAC or CAVLC, read off the PPS. This is what rules the small decoders in or out. */
  entropy?: 'CABAC' | 'CAVLC';
  /** The constraint flags byte, because Baseline + constraint_set1 is "Constrained Baseline". */
  constraints?: number;
}

/** Read the encoding out of a keyframe access unit, or `undefined` if it carries no parameter sets. */
export function encodingOf(au: Buffer): Encoding | undefined {
  const nals = nalUnits(au);
  // H.265 first: its SPS is NAL type 33 with a 2-byte header, and its type bits do not collide.
  for (const nal of nals) {
    if (((nal[0]! >> 1) & 0x3f) !== 33 || nal.length < 4) continue;
    const b = unescape(nal);
    // 2-byte NAL header, then sps_video_parameter_set_id(4) + max_sub_layers_minus1(3) + nesting(1),
    // then profile_tier_level: general_profile_space(2) general_tier_flag(1) general_profile_idc(5).
    const idc = b[3]! & 0x1f;
    return { codec: 'h265', profile: H265_PROFILES[idc] ?? `profile_idc ${idc}` };
  }

  const sps = nals.find((n) => (n[0]! & 0x1f) === 7);
  if (!sps || sps.length < 4) return undefined;
  const s = unescape(sps);
  const idc = s[1]!;
  const out: Encoding = {
    codec: 'h264',
    profile: H264_PROFILES[idc] ?? `profile_idc ${idc}`,
    level: (s[3]! / 10).toFixed(1),
    constraints: s[2]!,
  };
  // Constrained Baseline is Baseline with constraint_set1_flag — the profile Broadway actually targets.
  if (idc === 66 && (s[2]! & 0x40) !== 0) out.profile = 'Constrained Baseline';

  const pps = nals.find((n) => (n[0]! & 0x1f) === 8);
  if (pps) {
    const bits = new Bits(unescape(pps).subarray(1));
    bits.ue(); // pic_parameter_set_id
    bits.ue(); // seq_parameter_set_id
    out.entropy = bits.bit() === 1 ? 'CABAC' : 'CAVLC';
  }
  return out;
}
