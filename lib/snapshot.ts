/**
 * A still from a live keyframe, decoded in-process — no `ffmpeg`, no spawned binary, no download.
 *
 * Broadway is an emscripten build of Android's H.264 decoder: ~300 KB of asm.js, one artifact for
 * every architecture, and it runs wherever Node runs — a Homey Pro of either generation, a self-hosted
 * server, and Homey Cloud, where a spawned binary never will. `jpeg-js` encodes the result and is
 * already in the tree (the SDK's own v2 push-thumbnail decoder uses it).
 *
 * **Broadway decodes BASELINE only.** That is the whole risk. Baseline has no CABAC and no 8×8
 * transform, and a Main/High stream fed to it does not fail cleanly — it produces a picture that is
 * subtly or wildly wrong. So nothing reaches the decoder until {@link supportedBy} has read the
 * profile out of the stream's own parameter sets and said yes; anything else is refused by name, and
 * that camera has no Snapshot image — there is nothing behind this to fall back to, by design.
 *
 * Measured on the reference clips in `test/`: ~45 ms to construct the decoder, ~280 ms for the first
 * decode (asm.js warm-up) then 2–4 ms, ~6 ms for the colour conversion and ~70 ms for the JPEG. Around
 * 400 ms cold and 80 ms warm for a 560×304 frame — comfortably inside what a snapshot may cost.
 *
 * `tools/probe-snapshot.ts` runs this against a real account without a Homey, and `--save` writes the
 * JPEGs out — the only way to tell a correct decode from a plausible-looking wrong one.
 */

import { createRequire } from 'node:module';
import { encode as encodeJpeg } from 'jpeg-js';
import { codedGeometry, extractParamSets, type CodedGeometry } from '@mega-yfue/eufy-sdk';
import { encodingOf, type Encoding } from './video-profile.js';

/** JPEG quality. 85 is the usual "no visible artefacts, half the bytes" point. */
const QUALITY = 85;

/**
 * Whether Broadway can decode what this stream says it is.
 *
 * Constrained Baseline is what Broadway actually targets; plain Baseline is a superset it also
 * handles. CABAC is the disqualifier — it is Main-and-above only, and its absence is what "baseline"
 * means in practice. An unread profile (`undefined`) is a no: guessing is exactly the mistake that
 * turns into a wrong picture rather than an error.
 */
export function supportedBy(encoding: Encoding | undefined): boolean {
  if (!encoding || encoding.codec !== 'h264') return false;
  return encoding.profile.includes('Baseline') && encoding.entropy !== 'CABAC';
}

/**
 * The stream is one Broadway must not be given.
 *
 * Its own class because the caller's response differs from every other failure: a timeout or an
 * offline camera is worth retrying on the next snapshot, while a profile is a property of the stream
 * and every keyframe after this one will say the same thing. Only this one is remembered.
 */
export class UnsupportedStreamError extends Error {
  constructor(readonly encoding: Encoding | undefined) {
    super(refusalFor(encoding));
    this.name = 'UnsupportedStreamError';
  }
}

/** Why a stream could not be decoded here, in words a log line can carry. */
export function refusalFor(encoding: Encoding | undefined): string {
  if (!encoding) return 'no parameter sets in the keyframe';
  const what = [encoding.codec.toUpperCase(), encoding.profile, encoding.entropy].filter(Boolean).join(' ');
  return `${what} — the in-process decoder handles H.264 Baseline without CABAC`;
}

/**
 * YUV 4:2:0 planar (I420) → RGBA, BT.601 limited range, reading a WINDOW out of a coded picture.
 *
 * Limited range because that is what a camera signals: luma spans 16–235, not 0–255. Treating it as
 * full range is the classic washed-out-greys bug, and it looks plausible enough to ship by accident.
 * Integer coefficients, so a 640×368 frame converts in single-digit milliseconds.
 *
 * The window is not a feature, it is the crop: a decoder hands back the MACROBLOCK-ALIGNED picture, so
 * a 1080p stream arrives 1088 rows tall with 8 rows of encoder padding, and the offsets that turn one
 * into the other come off the stream's own parameter sets. Reading the window here rather than copying
 * the planes first means the crop costs nothing — the conversion had to walk every output pixel anyway.
 */
export function yuvToRgba(yuv: Uint8Array, coded: Size, view: Rect): Buffer {
  const out = Buffer.allocUnsafe(view.width * view.height * 4);
  const chromaWidth = coded.width >> 1;
  const uPlane = coded.width * coded.height;
  const vPlane = uPlane + (coded.width * coded.height) / 4;

  for (let row = 0; row < view.height; row++) {
    const srcRow = view.top + row;
    for (let col = 0; col < view.width; col++) {
      const srcCol = view.left + col;
      const y = yuv[srcRow * coded.width + srcCol]! - 16;
      const chroma = (srcRow >> 1) * chromaWidth + (srcCol >> 1);
      const u = yuv[uPlane + chroma]! - 128;
      const v = yuv[vPlane + chroma]! - 128;
      const p = (row * view.width + col) * 4;
      out[p] = clamp((298 * y + 409 * v + 128) >> 8);
      out[p + 1] = clamp((298 * y - 100 * u - 208 * v + 128) >> 8);
      out[p + 2] = clamp((298 * y + 516 * u + 128) >> 8);
      out[p + 3] = 255;
    }
  }
  return out;
}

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

const clamp = (n: number): number => (n < 0 ? 0 : n > 255 ? 255 : n);

/** A decoded still. */
export interface Still {
  jpeg: Buffer;
  width: number;
  height: number;
}

/** The Broadway decoder's shape, which ships no types of its own. */
interface Broadway {
  decode(data: Uint8Array): void;
  onPictureDecoded: (buffer: Uint8Array, width: number, height: number) => void;
}

/**
 * Load Broadway.
 *
 * `createRequire` because the package is CommonJS asm.js from 2015 and this app is ESM, and because
 * only `Player/Decoder` is wanted — the package's own entry point pulls in `YUVCanvas`, which needs a
 * DOM. The `print`/`printErr` globals are what the emscripten runtime of that era writes its output
 * through; without them the module throws on construction. They are set to no-ops rather than to the
 * app log, because what they carry is decoder-internal chatter, not diagnostics.
 */
function loadBroadway(): new (opts: { rgb: boolean }) => Broadway {
  const globals = globalThis as unknown as Record<string, unknown>;
  globals.print ??= () => {};
  globals.printErr ??= () => {};
  return createRequire(import.meta.url)('broadway-player/Player/Decoder') as new (opts: {
    rgb: boolean;
  }) => Broadway;
}

/**
 * Turns Annex-B access units into a still.
 *
 * Stateful on purpose: one instance per capture, because a decoder holds the parameter sets and the
 * reference picture, and the asm.js warm-up is paid once per instance rather than once per frame.
 */
export class SnapshotDecoder {
  private decoder?: Broadway;
  private picture?: Still;
  /** The encoding read off the first keyframe that carried parameter sets. */
  encoding?: Encoding;
  /**
   * The two sizes the stream declares, from the same parameter sets.
   *
   * `undefined` when they could not be read, which is not fatal: the picture is then emitted at the size
   * the decoder reports, padding and all, because a snapshot with eight extra rows beats no snapshot.
   */
  geometry?: CodedGeometry;

  /**
   * Feed one access unit; answer a still once one is complete.
   *
   * Returns `undefined` for a frame the decoder cannot yet make a picture from — a delta frame before
   * any keyframe, or a keyframe whose first IDR came out partial, which is common on a cold stream.
   * The caller keeps feeding.
   *
   * @throws if the stream is one Broadway must not be given. See {@link supportedBy}.
   */
  feed(au: Buffer): Still | undefined {
    if (!this.encoding) {
      const sets = extractParamSets(au);
      if (!sets) return undefined; // no parameter sets yet — nothing to check, and nothing to decode
      const found = encodingOf(sets);
      if (!found) return undefined;
      this.encoding = found;
      this.geometry = codedGeometry(sets);
      if (!supportedBy(found)) throw new UnsupportedStreamError(found);
    }

    this.decoder ??= this.build();
    this.picture = undefined;
    this.decoder.decode(new Uint8Array(au));
    return this.picture;
  }

  private build(): Broadway {
    const Decoder = loadBroadway();
    const decoder = new Decoder({ rgb: false });
    decoder.onPictureDecoded = (buffer, width, height) => {
      // Guard against a decoder that answers a zero-sized or short buffer rather than not answering:
      // `jpeg-js` would encode the uninitialised tail as noise instead of failing.
      if (!width || !height || buffer.length < width * height * 1.5) return;
      const view = this.viewOf({ width, height });
      const rgba = yuvToRgba(buffer, { width, height }, view);
      this.picture = {
        jpeg: Buffer.from(encodeJpeg({ data: rgba, width: view.width, height: view.height }, QUALITY).data),
        width: view.width,
        height: view.height,
      };
    };
    return decoder;
  }

  /**
   * The window of a decoded picture that is the picture.
   *
   * BROADWAY DOES NOT CROP. Its `Player/Decoder` hands back the macroblock-aligned buffer and reports its
   * dimensions; the only cropping in the package is in `YUVCanvas`, which needs a DOM and is not loaded
   * here. Measured against a reference decode of the same access unit, a 1920×1080 Baseline keyframe comes
   * back as 1920×1088 — bit-identical to the reference over the 1080 rows that are the picture, with 8 rows
   * of encoder padding under them. So the crop is this module's to apply, from the offsets the stream
   * declares, and it is what makes the output bit-exact rather than merely close.
   *
   * The declared size is trusted only where it FITS what the decoder produced. A stream whose parameter
   * sets and whose decoded picture disagree is one where cropping to the declaration would read past the
   * end of a plane, so the whole decoded picture is answered instead.
   */
  private viewOf(decoded: Size): Rect {
    const g = this.geometry;
    const fits =
      g !== undefined &&
      g.crop.left + g.width <= decoded.width &&
      g.crop.top + g.height <= decoded.height &&
      g.width > 0 &&
      g.height > 0;
    return fits
      ? { left: g.crop.left, top: g.crop.top, width: g.width, height: g.height }
      : { left: 0, top: 0, ...decoded };
  }
}

/** One frame as the SDK's live stream delivers it. */
export interface LiveFrame {
  keyframe: boolean;
  data: Buffer;
}

/** The SDK's battery-budget notice: call `extend()` to keep a watched stream pulling. */
export interface BudgetNotice {
  extend(): void;
}

/**
 * A live stream, narrowed to what this app consumes. `stop` and `budget` matter to anyone HOLDING
 * a stream: a battery camera's shared source auto-stops its pull ~45 s in unless a consumer
 * extends the budget, and a feed can stop under a consumer for other reasons too (the SDK
 * documents cameras that simply go quiet). A capture that grabs one keyframe never sees either;
 * a long-lived consumer that ignores them starves mid-view.
 */
export interface LiveSource {
  stop(): void;
  on(event: 'video', listener: (frame: LiveFrame) => void): unknown;
  on(event: 'error', listener: (err: Error) => void): unknown;
  on(event: 'stop', listener: () => void): unknown;
  on(event: 'budget', listener: (notice: BudgetNotice) => void): unknown;
}

/**
 * Open a live stream, take the first decodable keyframe, and close it again.
 *
 * The stream is a SHARED consumer, so a snapshot taken while someone is already watching costs
 * nothing extra on the wire; taken on an idle camera it is the call that opens the pull, which is why
 * it must close promptly rather than linger.
 */
export async function captureStill(open: () => Promise<LiveSource>, timeoutMs = 20_000): Promise<Still> {
  const decoder = new SnapshotDecoder();
  const stream = await open();

  return await new Promise<Still>((resolve, reject) => {
    const finish = (still?: Still, err?: Error): void => {
      clearTimeout(timer);
      try {
        stream.stop();
      } catch {
        /* already stopped; the still is what matters */
      }
      if (still) resolve(still);
      else reject(err ?? new Error('no still'));
    };
    const timer = setTimeout(() => finish(undefined, new Error('no decodable keyframe in time')), timeoutMs);

    stream.on('error', (err) => finish(undefined, err));
    stream.on('video', (frame) => {
      try {
        const still = decoder.feed(frame.data);
        if (still) finish(still);
      } catch (err) {
        // An unsupported profile: there is no point waiting for another keyframe, they are all the same.
        finish(undefined, err instanceof Error ? err : new Error(String(err)));
      }
    });
  });
}
