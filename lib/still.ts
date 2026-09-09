/**
 * Planar 4:2:0 → JPEG. No decoder, no SDK, no native binary — a pixel loop and a vendored encoder.
 *
 * Split out of `lib/snapshot.ts` so the HEVC worker can import it WITHOUT dragging the rest of that
 * module in. The worker's whole point is that its address space is thrown away after each capture
 * (see `lib/hevc.ts`), and that only pays if the encode happens inside it: a 1080p picture is about
 * 6 MB of planes and the RGBA buffer is several more, while the JPEG that comes back is ~55 KB. Doing
 * the encode in the parent moves the cost back to the process that has to survive, which is measurably
 * the difference between memory that settles and memory that climbs.
 */

import { encodeJpeg } from './vendor/jpeg-encoder.js';

/** JPEG quality. 85 is the usual "no visible artefacts, half the bytes" point. */
const QUALITY = 85;

/**
 * The longest edge a still is encoded at. Larger pictures are sampled down by a whole-number step.
 *
 * This is a MEMORY bound, not a quality preference: an RGBA buffer is four bytes a pixel — 8.3 MB at
 * 1080p, 2 MB once a 1080p frame is stepped to 960x540 — and that buffer is live at the same moment as
 * the decoder's planes and the encoder's tables.
 *
 * It buys LESS than it looks like it should, and the first version of this note claimed otherwise.
 * Measured across 480x270 → 1080p in fresh processes, the JPEG encode costs the SAME at every size —
 * it was a flat ~40 MB with stock `jpeg-js`, and is a flat ~8.5 with the vendored encoder — because
 * nearly all of it is table-building that never looks at a pixel (`lib/vendor/jpeg-encoder.ts`). So
 * the downscale bounds the RGBA buffer and nothing else. What actually keeps a capture from killing
 * the app is running the whole pipeline in a disposable thread (`lib/hevc.ts`); this is the cheap part
 * on top.
 *
 * 720p and below pass through untouched.
 */
export const MAX_DIMENSION = 1280;

/**
 * A planar 4:2:0 picture as a decoder hands it over, plus the window of it that is the picture.
 *
 * The two decoders answer differently and this is what reconciles them. Broadway returns ONE
 * macroblock-aligned I420 buffer and reports its padded size, so its planes are views into that buffer
 * at the coded stride and the window carries the crop. The HEVC decoder returns three tight planes
 * already at the display size, so its strides are the picture's own and the window starts at 0.
 */
export interface Planes {
  /**
   * Samples, one per element and never packed. `Uint16Array` because the HEVC decoder answers in one —
   * see `HevcPicture` in `lib/hevc.ts` — while Broadway answers bytes; every value is 0-255 either way.
   */
  y: Uint8Array | Uint16Array;
  u: Uint8Array | Uint16Array;
  v: Uint8Array | Uint16Array;
  /** Bytes per luma row, and per chroma row — NOT necessarily the picture's width. */
  strideY: number;
  strideC: number;
  /** The region of those planes that is the picture. */
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * Planar 4:2:0 → JPEG, BT.601 limited range, sampled down to {@link MAX_DIMENSION}.
 *
 * Limited range because that is what a camera signals: luma spans 16–235, not 0–255. Treating it as
 * full range is the classic washed-out-greys bug, and it looks plausible enough to ship by accident.
 * Integer coefficients throughout.
 *
 * The crop and the downscale are both folded into this one pass rather than done as buffer copies
 * before it: the conversion has to visit every output pixel anyway, so reading the source at an offset
 * and a stride costs nothing, and never materialising the full-size RGBA is most of what keeps the
 * memory bound (see {@link MAX_DIMENSION}).
 *
 * The step is a whole number, so this is point sampling rather than an area average — visibly harsher on
 * fine detail than a proper resample, and chosen for it: an averaging filter needs a second buffer and a
 * multiply per source pixel, which is the cost this exists to avoid.
 */
export function toStill(planes: Planes, maxDimension = MAX_DIMENSION): Still {
  const step = Math.max(1, Math.ceil(Math.max(planes.width, planes.height) / maxDimension));
  const width = Math.max(1, Math.floor(planes.width / step));
  const height = Math.max(1, Math.floor(planes.height / step));
  const rgba = Buffer.allocUnsafe(width * height * 4);

  for (let row = 0; row < height; row++) {
    const srcRow = planes.top + row * step;
    const lumaRow = srcRow * planes.strideY;
    const chromaRow = (srcRow >> 1) * planes.strideC;
    for (let col = 0; col < width; col++) {
      const srcCol = planes.left + col * step;
      const y = planes.y[lumaRow + srcCol]! - 16;
      const chroma = chromaRow + (srcCol >> 1);
      const u = planes.u[chroma]! - 128;
      const v = planes.v[chroma]! - 128;
      const p = (row * width + col) * 4;
      rgba[p] = clamp((298 * y + 409 * v + 128) >> 8);
      rgba[p + 1] = clamp((298 * y - 100 * u - 208 * v + 128) >> 8);
      rgba[p + 2] = clamp((298 * y + 516 * u + 128) >> 8);
      rgba[p + 3] = 255;
    }
  }
  return { jpeg: Buffer.from(encodeJpeg({ data: rgba, width, height }, QUALITY).data), width, height };
}

/**
 * Split one macroblock-aligned I420 buffer into planes, with the crop as the window.
 *
 * This is Broadway's layout: the three planes are consecutive in a single buffer sized by the CODED
 * geometry, which is why the chroma offsets are computed from the coded size and not from the picture's.
 */
export function planesOfI420(buffer: Uint8Array, coded: Size, view: Rect): Planes {
  const luma = coded.width * coded.height;
  return {
    y: buffer,
    u: buffer.subarray(luma, luma + luma / 4),
    v: buffer.subarray(luma + luma / 4),
    strideY: coded.width,
    strideC: coded.width >> 1,
    ...view,
  };
}

const clamp = (n: number): number => (n < 0 ? 0 : n > 255 ? 255 : n);

/** A width/height pair in luma samples. */
export interface Size {
  width: number;
  height: number;
}

/** The region of a coded picture that is actually the picture. */
export interface Rect extends Size {
  left: number;
  top: number;
}

/** A decoded still. */
export interface Still {
  jpeg: Buffer;
  width: number;
  height: number;
}
