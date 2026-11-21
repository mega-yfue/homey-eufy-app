/**
 * Annex-B H.264/H.265 → fragmented MP4, with no dependencies, no subprocess and no re-encode.
 *
 * The camera already hands over exactly what a player wants. `camera().live()` delivers clean Annex-B
 * access units over P2P; all that is missing is a container. This writes one — ISO BMFF boxes only —
 * so a live view costs the box headers and nothing else.
 *
 * Ported from `mega_preview`'s `scripts/control/fmp4.mjs`, where it was verified playing in a browser
 * off a HomeBase-attached camera. Two things are done differently here, both corrections rather than
 * preferences; each is documented where it happens:
 *
 *   1. Parameter sets are stripped from the samples ({@link toLengthPrefixed}). `avc1`/`hvc1` name a
 *      sample entry whose parameter sets live in the entry ALONE; carrying them in-band as well is
 *      invalid, and tolerated by Chrome rather than legal.
 *   2. The HEVC chroma format and bit depths are PARSED from the SPS ({@link buildHvcC}) instead of
 *      assumed to be 4:2:0 8-bit, and a stream with more than one temporal layer no longer throws.
 *
 *   init     ftyp + moov(trak(stsd(avc1|hvc1)) + mvex(trex))     once per stream
 *   fragment moof(mfhd + traf(tfhd + tfdt + trun)) + mdat        once per frame
 *
 * One frame per fragment: lowest latency, ~108 bytes of overhead per frame, and nothing accumulates.
 */

/** Movie/media timescale. Milliseconds: the frame cadence observable here is arrival time, not PTS. */
export const TIMESCALE = 1000;

/** Which of the two codecs a stream is. */
export type Codec = "avc" | "hevc";

/** The parameter sets an init segment is built from. */
export interface ParameterSets {
  sps?: Buffer;
  pps?: Buffer;
  vps?: Buffer;
}

/* ------------------------------------------------------------------ box plumbing */

const u8 = (...bytes: number[]): Buffer => Buffer.from(bytes);
const u16 = (n: number): Buffer => {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(n >>> 0);
  return b;
};
const u32 = (n: number): Buffer => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0);
  return b;
};
const u64 = (n: number): Buffer => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(n));
  return b;
};

/** An ISO BMFF box: size, fourCC, payload. */
function box(type: string, ...parts: Buffer[]): Buffer {
  const payload = Buffer.concat(parts);
  return Buffer.concat([
    u32(payload.length + 8),
    Buffer.from(type, "latin1"),
    payload,
  ]);
}

/** A full box — a box whose payload starts with a version byte and 24 flag bits. */
function fullBox(
  type: string,
  version: number,
  flags: number,
  ...parts: Buffer[]
): Buffer {
  return box(
    type,
    u8(version, (flags >> 16) & 0xff, (flags >> 8) & 0xff, flags & 0xff),
    ...parts,
  );
}

/** The unity video matrix every muxer writes into tkhd/mvhd. */
const MATRIX = Buffer.concat([
  u32(0x00010000),
  u32(0),
  u32(0),
  u32(0),
  u32(0x00010000),
  u32(0),
  u32(0),
  u32(0),
  u32(0x40000000),
]);

/* ------------------------------------------------------------------ Annex-B */

/** Split an access unit into NALs on 3- and 4-byte start codes. */
export function parseAnnexB(buf: Buffer): Buffer[] {
  const nals: Buffer[] = [];
  let start = -1;
  for (let i = 0; i + 2 < buf.length; i++) {
    if (buf[i] !== 0 || buf[i + 1] !== 0) continue;
    let codeLen = 0;
    if (buf[i + 2] === 1) codeLen = 3;
    else if (buf[i + 2] === 0 && i + 3 < buf.length && buf[i + 3] === 1)
      codeLen = 4;
    if (!codeLen) continue;
    if (start >= 0) nals.push(buf.subarray(start, i));
    start = i + codeLen;
    i += codeLen - 1;
  }
  if (start >= 0 && start < buf.length) nals.push(buf.subarray(start));
  return nals.filter((n) => n.length > 0);
}

/**
 * What an access unit looks like on the wire, as one line for a log: its size, where its first start
 * code sits and how long that code is, and the two header bytes of every NAL in order.
 *
 * Header bytes rather than NAL types, because the type depends on the codec and this is read exactly
 * when the codec is in doubt: `4001 4201 4401 2601` is an H.265 VPS, SPS, PPS and IDR, `67.. 68.. 65..`
 * an H.264 SPS, PPS and IDR. A raw demuxer probes the head of the stream for a start code and for
 * parameter sets ahead of the first picture, and neither is visible from "bytes were written".
 */
export function describeAccessUnit(data: Buffer): string {
  let offset = -1;
  let codeLen = 0;
  for (let i = 0; i + 2 < data.length && offset < 0; i++) {
    if (data[i] !== 0 || data[i + 1] !== 0) continue;
    if (data[i + 2] === 1) [offset, codeLen] = [i, 3];
    else if (data[i + 2] === 0 && data[i + 3] === 1) [offset, codeLen] = [i, 4];
  }
  const nals = parseAnnexB(data);
  const shown = nals.slice(0, MAX_DESCRIBED_NALS).map((nal) => nal.subarray(0, 2).toString("hex"));
  const start =
    offset < 0
      ? `no start code (begins ${data.subarray(0, 8).toString("hex")})`
      : `${codeLen}-byte start code at offset ${offset}`;
  return (
    `${data.length} B, ${start}, ${nals.length} NAL(s)` +
    (shown.length ? ` with headers ${shown.join(" ")}` : "") +
    (nals.length > shown.length ? " …" : "")
  );
}

/** How many NAL headers {@link describeAccessUnit} spells out; a sliced picture can carry dozens. */
const MAX_DESCRIBED_NALS = 12;

/**
 * The HEVC NAL type, or -1 if this is not a plausible HEVC NAL header.
 *
 * Reading only `(b >> 1) & 0x3f` is a trap: an H.264 P-slice header (0x41) decodes as "type 32", i.e.
 * a VPS, and an H.264 SPS (0x67) as type 51. The two-byte HEVC header settles it — nuh_layer_id 0
 * and a non-zero nuh_temporal_id_plus1, which every real HEVC NAL has.
 */
function hevcNalType(nal: Buffer): number {
  if (nal.length < 2) return -1;
  if ((nal[0]! & 0x81) !== 0) return -1;
  if ((nal[1]! & 0x07) === 0) return -1;
  return (nal[0]! >> 1) & 0x3f;
}

/** The H.264 NAL type, or -1 when the forbidden_zero_bit says this is not one. */
function avcNalType(nal: Buffer): number {
  if (nal.length < 1 || (nal[0]! & 0x80) !== 0) return -1;
  return nal[0]! & 0x1f;
}

/**
 * Which codec these NALs are, by parameter-set NAL type. `undefined` when no parameter set is
 * present — a P-frame alone cannot tell us, which is why the init segment is built from a keyframe.
 */
export function detectCodec(nals: Buffer[]): Codec | undefined {
  for (const nal of nals) {
    if (avcNalType(nal) === 7 && ((nal[0]! >> 5) & 3) !== 0) return "avc"; // 0x67
    const t = hevcNalType(nal);
    if (t === 32 || t === 33 || t === 34) return "hevc"; // VPS / SPS / PPS
  }
  return undefined;
}

/**
 * Does this frame start a decodable picture?
 *
 * The stream flags keyframes, but the container must not depend on that: a viewer primed on a delta
 * frame decodes garbage. So this reads the NAL types — H.264 IDR (5) or SPS (7); H.265 IRAP (16-23)
 * or a parameter set (32-34). With `codec` unknown both rules are tried, and they do not collide: an
 * H.264 IDR byte (0x65) reads as H.265 type 50, and an H.265 IDR byte (0x26) as H.264 type 6 (SEI).
 */
export function isKeyframe(nals: Buffer[], codec?: Codec): boolean {
  for (const nal of nals) {
    if (codec !== "hevc") {
      const t = avcNalType(nal);
      if (t === 5 || t === 7) return true;
    }
    if (codec !== "avc") {
      const t = hevcNalType(nal);
      if ((t >= 16 && t <= 23) || (t >= 32 && t <= 34)) return true;
    }
  }
  return false;
}

/** Collect the parameter sets an init segment needs. Missing ones come back undefined. */
export function collectParameterSets(
  nals: Buffer[],
  codec: Codec,
): ParameterSets {
  const out: ParameterSets = {};
  for (const nal of nals) {
    if (codec === "avc") {
      const t = avcNalType(nal);
      if (t === 7) out.sps ??= Buffer.from(nal);
      if (t === 8) out.pps ??= Buffer.from(nal);
    } else {
      const t = hevcNalType(nal);
      if (t === 32) out.vps ??= Buffer.from(nal);
      if (t === 33) out.sps ??= Buffer.from(nal);
      if (t === 34) out.pps ??= Buffer.from(nal);
    }
  }
  return out;
}

/** Whether a NAL is a parameter set — the thing that belongs in the sample entry, not in a sample. */
function isParameterSet(nal: Buffer, codec: Codec): boolean {
  if (codec === "avc") {
    const t = avcNalType(nal);
    return t === 7 || t === 8 || t === 9; // SPS, PPS, AUD
  }
  const t = hevcNalType(nal);
  return (t >= 32 && t <= 34) || t === 35; // VPS, SPS, PPS, AUD
}

/**
 * Annex-B frame → an AVCC/HVCC sample: every NAL prefixed with its 4-byte big-endian length.
 *
 * **Parameter sets are dropped.** `avc1` and `hvc1` name a sample entry that carries its parameter
 * sets in the entry ALONE; a stream that also repeats them in the samples is `avc3`/`hev1` territory,
 * and writing `hvc1` over in-band sets is invalid however many players tolerate it. Every viewer here
 * is handed the init segment before its first fragment, so there is nothing to recover from.
 */
export function toLengthPrefixed(nals: Buffer[], codec: Codec): Buffer {
  const parts: Buffer[] = [];
  for (const nal of nals) {
    if (isParameterSet(nal, codec)) continue;
    parts.push(u32(nal.length), nal);
  }
  return Buffer.concat(parts);
}

/** Strip emulation-prevention bytes (00 00 03 → 00 00) to get the raw RBSP. */
function rbsp(nal: Buffer): Buffer {
  const out = Buffer.alloc(nal.length);
  let n = 0;
  for (let i = 0; i < nal.length; i++) {
    if (i >= 2 && nal[i] === 3 && nal[i - 1] === 0 && nal[i - 2] === 0)
      continue;
    out[n++] = nal[i]!;
  }
  return out.subarray(0, n);
}

/** A bit reader over an RBSP, with the Exp-Golomb decoding an SPS is written in. */
class Bits {
  private at = 0;
  constructor(private readonly buf: Buffer) {}

  u(count: number): number {
    let value = 0;
    for (let i = 0; i < count; i++) {
      const byte = this.buf[this.at >> 3];
      if (byte === undefined) throw new Error("SPS ended mid-field");
      value = (value << 1) | ((byte >> (7 - (this.at & 7))) & 1);
      this.at++;
    }
    return value >>> 0;
  }

  /** Unsigned Exp-Golomb: a run of N zeroes, a one, then N more bits. */
  ue(): number {
    let zeroes = 0;
    while (this.u(1) === 0) {
      if (++zeroes > 31) throw new Error("SPS: Exp-Golomb run too long");
    }
    return zeroes === 0 ? 0 : (1 << zeroes) - 1 + this.u(zeroes);
  }

  skip(count: number): void {
    this.at += count;
  }
}

/* ------------------------------------------------------------------ codec configuration */

/** avcC (ISO/IEC 14496-15 §5.3.3.1). Profile, compatibility and level are read straight off the SPS. */
function buildAvcC({ sps, pps }: { sps: Buffer; pps: Buffer }): Buffer {
  return box(
    "avcC",
    u8(
      1,
      sps[1]!,
      sps[2]!,
      sps[3]!,
      0xff /* lengthSizeMinusOne = 3 */,
      0xe1 /* numOfSPS = 1 */,
    ),
    u16(sps.length),
    sps,
    u8(1),
    u16(pps.length),
    pps,
  );
}

/**
 * What an `hvcC` box needs from the SPS beyond the profile_tier_level it copies verbatim.
 *
 * `profile_tier_level` is skipped rather than decoded field by field: its layout is fixed — 88 bits
 * for the general part, 8 for the level, then two flags per sub-layer, a pad to eight, and 88+8 more
 * per sub-layer that declares them — and everything this needs comes after it.
 */
function parseHevcSps(sps: Buffer): {
  chromaFormat: number;
  bitDepthLuma: number;
  bitDepthChroma: number;
} {
  const bits = new Bits(rbsp(sps.subarray(2))); // past the 2-byte HEVC NAL header
  bits.skip(4); // sps_video_parameter_set_id
  const maxSubLayersMinus1 = bits.u(3);
  bits.skip(1); // sps_temporal_id_nesting_flag

  bits.skip(88 + 8); // general profile_tier_level, including general_level_idc
  const profilePresent: boolean[] = [];
  const levelPresent: boolean[] = [];
  for (let i = 0; i < maxSubLayersMinus1; i++) {
    profilePresent.push(bits.u(1) === 1);
    levelPresent.push(bits.u(1) === 1);
  }
  if (maxSubLayersMinus1 > 0) bits.skip(2 * (8 - maxSubLayersMinus1)); // reserved_zero_2bits
  for (let i = 0; i < maxSubLayersMinus1; i++) {
    if (profilePresent[i]) bits.skip(88);
    if (levelPresent[i]) bits.skip(8);
  }

  bits.ue(); // sps_seq_parameter_set_id
  const chromaFormat = bits.ue();
  if (chromaFormat === 3) bits.skip(1); // separate_colour_plane_flag
  bits.ue(); // pic_width_in_luma_samples
  bits.ue(); // pic_height_in_luma_samples
  if (bits.u(1) === 1) {
    bits.ue();
    bits.ue();
    bits.ue();
    bits.ue(); // conformance window offsets
  }
  return {
    chromaFormat,
    bitDepthLuma: bits.ue() + 8,
    bitDepthChroma: bits.ue() + 8,
  };
}

/**
 * hvcC (ISO/IEC 14496-15 §8.3.3.1).
 *
 * The 12-byte profile_tier_level is copied verbatim out of the SPS RBSP, which is exact: the general
 * part sits at a fixed offset whatever the number of temporal layers. The chroma format and bit
 * depths are PARSED — the version this was ported from assumed 4:2:0 8-bit and said so, and an
 * assumption in a box a decoder configures itself from is the kind that produces a plausible-looking
 * wrong picture rather than an error.
 */
function buildHvcC({
  vps,
  sps,
  pps,
}: {
  vps: Buffer;
  sps: Buffer;
  pps: Buffer;
}): Buffer {
  const ptl = rbsp(sps.subarray(2)).subarray(1, 13);
  if (ptl.length !== 12)
    throw new Error("hvcC: SPS too short for profile_tier_level");
  const { chromaFormat, bitDepthLuma, bitDepthChroma } = parseHevcSps(sps);

  const nalArray = (type: number, nal: Buffer): Buffer =>
    Buffer.concat([u8(0x20 | type), u16(1), u16(nal.length), nal]);
  return box(
    "hvcC",
    u8(1),
    ptl,
    u16(0xf000), // min_spatial_segmentation_idc = 0
    u8(0xfc), // parallelismType = 0
    u8(0xfc | (chromaFormat & 0x03)),
    u8(0xf8 | ((bitDepthLuma - 8) & 0x07)),
    u8(0xf8 | ((bitDepthChroma - 8) & 0x07)),
    u16(0), // avgFrameRate = unspecified
    u8(0x0f), // constantFrameRate 0 | numTemporalLayers 1 | temporalIdNested 1 | lengthSizeMinusOne 3
    u8(3), // numOfArrays: VPS, SPS, PPS
    nalArray(32, vps),
    nalArray(33, sps),
    nalArray(34, pps),
  );
}

/** The visual sample entry (avc1 or hvc1) that goes inside stsd. */
function sampleEntry({
  codec,
  width,
  height,
  config,
}: {
  codec: Codec;
  width: number;
  height: number;
  config: Buffer;
}): Buffer {
  const name = Buffer.alloc(32); // compressorname: a 31-byte Pascal string, zero-filled
  return box(
    codec === "avc" ? "avc1" : "hvc1",
    u8(0, 0, 0, 0, 0, 0),
    u16(1), // data_reference_index
    u16(0),
    u16(0),
    u32(0),
    u32(0),
    u32(0), // pre_defined / reserved
    u16(width),
    u16(height),
    u32(0x00480000),
    u32(0x00480000), // 72 dpi
    u32(0),
    u16(1), // frame_count
    name,
    u16(0x0018), // depth
    Buffer.from([0xff, 0xff]), // pre_defined = -1
    config,
  );
}

/**
 * The init segment: `ftyp` plus a `moov` describing one video track with no samples in it.
 *
 * @throws when a parameter set the codec needs is missing — a plausible-looking init built from half
 * the sets is a stream that fails in the player rather than here.
 */
export function buildInit({
  codec,
  width,
  height,
  sps,
  pps,
  vps,
}: { codec: Codec; width: number; height: number } & ParameterSets): Buffer {
  if (!sps || !pps) throw new Error("init: missing SPS/PPS");
  if (codec === "hevc" && !vps) throw new Error("init: HEVC needs a VPS");
  const config =
    codec === "avc"
      ? buildAvcC({ sps, pps })
      : buildHvcC({ vps: vps!, sps, pps });

  const brand = codec === "avc" ? "avc1" : "hvc1";
  const ftyp = box(
    "ftyp",
    Buffer.from("isom", "latin1"),
    u32(0x200),
    Buffer.from("isom", "latin1"),
    Buffer.from("iso2", "latin1"),
    Buffer.from(brand, "latin1"),
    Buffer.from("iso6", "latin1"),
    Buffer.from("mp41", "latin1"),
  );

  const mvhd = fullBox(
    "mvhd",
    0,
    0,
    u32(0),
    u32(0),
    u32(TIMESCALE),
    u32(0), // duration 0 = unknown/live
    u32(0x00010000),
    u16(0x0100),
    u16(0),
    u32(0),
    u32(0),
    MATRIX,
    Buffer.alloc(24),
    u32(2), // next_track_ID
  );

  const tkhd = fullBox(
    "tkhd",
    0,
    3 /* enabled | in movie */,
    u32(0),
    u32(0),
    u32(1) /* track_ID */,
    u32(0),
    u32(0),
    u32(0),
    u32(0),
    u16(0),
    u16(0),
    u16(0),
    u16(0),
    MATRIX,
    u32(width << 16),
    u32(height << 16),
  );

  const mdhd = fullBox(
    "mdhd",
    0,
    0,
    u32(0),
    u32(0),
    u32(TIMESCALE),
    u32(0),
    u16(0x55c4),
    u16(0),
  );
  const hdlr = fullBox(
    "hdlr",
    0,
    0,
    u32(0),
    Buffer.from("vide", "latin1"),
    u32(0),
    u32(0),
    u32(0),
    Buffer.from("VideoHandler\0", "latin1"),
  );

  const dinf = box(
    "dinf",
    fullBox("dref", 0, 0, u32(1), fullBox("url ", 0, 1)),
  );
  const stbl = box(
    "stbl",
    fullBox(
      "stsd",
      0,
      0,
      u32(1),
      sampleEntry({ codec, width, height, config }),
    ),
    fullBox("stts", 0, 0, u32(0)),
    fullBox("stsc", 0, 0, u32(0)),
    fullBox("stsz", 0, 0, u32(0), u32(0)),
    fullBox("stco", 0, 0, u32(0)),
  );
  const minf = box(
    "minf",
    fullBox("vmhd", 0, 1, u16(0), u16(0), u16(0), u16(0)),
    dinf,
    stbl,
  );
  const trak = box("trak", tkhd, box("mdia", mdhd, hdlr, minf));

  // trex defaults are all zero: every sample carries its own duration, size and flags in the trun.
  const mvex = box(
    "mvex",
    fullBox("trex", 0, 0, u32(1), u32(1), u32(0), u32(0), u32(0)),
  );
  return Buffer.concat([ftyp, box("moov", mvhd, trak, mvex)]);
}

// One sample per fragment makes every box size constant, so the trun's data_offset — which points at
// the first byte of sample data, past the mdat header — is a compile-time constant too.
const MFHD_SIZE = 16;
const TFHD_SIZE = 16;
const TFDT_SIZE = 20;
const TRUN_SIZE = 32; // 8 hdr + 4 version/flags + 4 sample_count + 4 data_offset + 12 per-sample
const TRAF_SIZE = 8 + TFHD_SIZE + TFDT_SIZE + TRUN_SIZE;
const MOOF_SIZE = 8 + MFHD_SIZE + TRAF_SIZE;
const DATA_OFFSET = MOOF_SIZE + 8;

const SAMPLE_FLAGS_KEY = 0x02000000;
const SAMPLE_FLAGS_DELTA = 0x01010000;

/**
 * One consumer's view of the stream.
 *
 * Owns its own sequence number and `baseMediaDecodeTime`, so a viewer that joins ten minutes in starts
 * at zero rather than being told to seek. The sample bytes are shared; only these headers differ.
 */
export class Fmp4Session {
  private seq = 1;
  private decodeTime = 0;

  /**
   * Wrap one sample as `moof` + `mdat`.
   *
   * @param sample length-prefixed, from {@link toLengthPrefixed}
   * @param durationMs how long the frame is shown
   * @param keyframe whether it is a sync sample a viewer may start on
   */
  fragment(sample: Buffer, durationMs: number, keyframe: boolean): Buffer {
    const moof = box(
      "moof",
      fullBox("mfhd", 0, 0, u32(this.seq++)),
      box(
        "traf",
        fullBox("tfhd", 0, 0x020000, u32(1)), // default-base-is-moof
        fullBox("tfdt", 1, 0, u64(this.decodeTime)),
        fullBox(
          "trun",
          0,
          0x000701, // data-offset | sample-duration | sample-size | sample-flags
          u32(1),
          u32(DATA_OFFSET),
          u32(durationMs),
          u32(sample.length),
          u32(keyframe ? SAMPLE_FLAGS_KEY : SAMPLE_FLAGS_DELTA),
        ),
      ),
    );
    // Not defensive: the data_offset above is a constant derived from these sizes, so a box that grows
    // silently points the player at the wrong byte. Better to fail here than to ship a broken fragment.
    if (moof.length !== MOOF_SIZE)
      throw new Error(
        `moof size ${moof.length} != ${MOOF_SIZE} — data_offset is wrong`,
      );
    this.decodeTime += durationMs;
    return Buffer.concat([moof, box("mdat", sample)]);
  }
}
