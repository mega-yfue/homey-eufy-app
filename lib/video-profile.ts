/**
 * What a camera's keyframe says about how it was encoded — the question that decides which decoder,
 * if any, may be given it.
 *
 * One thing hangs on this: whether the in-process decoder (lib/snapshot.ts) can produce the on-demand
 * Snapshot image — and nothing else can, so a "no" here means this camera has no Snapshot image at all
 * (see [04 · Media](../docs/plan/04-media.md)). It turns on two facts:
 *
 *   1. **H.264, H.265 or AV1.** The small decoders are H.264-only.
 *   2. **Which profile, and CABAC or CAVLC.** Broadway is a build of Android's H.264 decoder and is
 *      BASELINE ONLY, and Baseline has no CABAC. A Main- or High-profile stream rules it out; measured
 *      against a reference decode, it returns no picture rather than a wrong one, but the profile is
 *      still read first so the refusal is by name and the caller can stop asking.
 *
 * **Geometry is deliberately NOT here.** The size a picture is coded at versus the size it is shown at
 * is a frame shape, so it comes from the SDK's `codedGeometry` — which reads the same parameter sets
 * this does, and is tested against the crop cases that make the two differ. What is left here is only
 * the decoder-capability question, which is this app's to answer.
 */

import { extractParamSets, type ParamSets } from '@mega-yfue/eufy-sdk';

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
  /** AV1 is carried so a stream that is neither H.264 nor H.265 is refused BY NAME rather than ignored. */
  codec: 'h264' | 'h265' | 'av1';
  profile: string;
  /** H.264 only: `level_idc / 10` — 4.0, 5.1, … */
  level?: string;
  /** H.264 only: CABAC or CAVLC, read off the PPS. This is what rules the small decoders in or out. */
  entropy?: 'CABAC' | 'CAVLC';
  /** The constraint flags byte, because Baseline + constraint_set1 is "Constrained Baseline". */
  constraints?: number;
}

/**
 * Read the encoding out of a keyframe's parameter sets, or `undefined` if they carry no readable SPS.
 *
 * Answers from the LAST SPS, which is the one in force — the same rule the SDK's geometry read follows,
 * and it matters on a camera that reconfigures mid-stream.
 */
export function encodingOf(sets: ParamSets): Encoding | undefined {
  const sps = sets.sps[sets.sps.length - 1];
  if (sets.codec === 'av1') return { codec: 'av1', profile: 'AV1' };
  if (!sps || sps.length < 4) return undefined;
  const s = unescape(sps);

  if (sets.codec === 'h265') {
    // 2-byte NAL header, then sps_video_parameter_set_id(4) + max_sub_layers_minus1(3) + nesting(1),
    // then profile_tier_level: general_profile_space(2) general_tier_flag(1) general_profile_idc(5).
    const idc = s[3]! & 0x1f;
    return { codec: 'h265', profile: H265_PROFILES[idc] ?? `profile_idc ${idc}` };
  }

  const idc = s[1]!;
  const out: Encoding = {
    codec: 'h264',
    profile: H264_PROFILES[idc] ?? `profile_idc ${idc}`,
    level: (s[3]! / 10).toFixed(1),
    constraints: s[2]!,
  };
  // Constrained Baseline is Baseline with constraint_set1_flag — the profile Broadway actually targets.
  if (idc === 66 && (s[2]! & 0x40) !== 0) out.profile = 'Constrained Baseline';

  const pps = sets.pps[0];
  if (pps) {
    const bits = new Bits(unescape(pps).subarray(1));
    bits.ue(); // pic_parameter_set_id
    bits.ue(); // seq_parameter_set_id
    out.entropy = bits.bit() === 1 ? 'CABAC' : 'CAVLC';
  }
  return out;
}

/** Convenience for a caller holding an access unit rather than the sets already pulled out of it. */
export function encodingIn(au: Buffer): Encoding | undefined {
  const sets = extractParamSets(au);
  return sets ? encodingOf(sets) : undefined;
}
