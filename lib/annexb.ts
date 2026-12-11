/**
 * Reading Annex-B H.264/H.265 access units: splitting one into NALs, telling a keyframe from a delta
 * frame, and describing one for a log. The camera hands these over as they are, and the live egress
 * (`lib/live-egress.ts`) passes them on untouched — this only reads them.
 */

/** Which of the two codecs a stream is. */
export type Codec = "avc" | "hevc";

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
 * Does this frame start a decodable picture?
 *
 * The stream flags keyframes, but the egress must not depend on that: a viewer primed on a delta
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
