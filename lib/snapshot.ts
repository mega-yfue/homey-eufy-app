/**
 * A still from a live keyframe, decoded in-process — no `ffmpeg`, no spawned binary, no download.
 *
 * Two decoders, chosen by what the stream says it is:
 *
 *   - **H.264 Baseline** → Broadway, an emscripten build of Android's H.264 decoder. ~300 KB of asm.js,
 *     one artifact for every architecture, near-zero resident memory. Measured bit-exact.
 *   - **H.265** → `lib/hevc.ts`. eufy's cameras stream H.265, so on this fleet it is the one that runs.
 *     Also bit-exact, and it costs about 23 MB of WASM heap per capture (see that module).
 *
 * Anything else — H.264 Main or High, AV1 — is refused BY NAME on the first keyframe, so the caller stops
 * asking rather than reopening the camera for every snapshot. Broadway must never be handed a Main or
 * High stream on the chance it copes: it is Baseline-only, and while it was measured answering no picture
 * rather than a wrong one, a decoder that half-decodes is the failure that ships as a plausible image.
 *
 * Both decoders run wherever Node runs — a Homey Pro of either generation, a self-hosted server, and
 * Homey Cloud, where a spawned binary never will.
 *
 * `tools/probe-snapshot.ts` runs this against a real account without a Homey, and `--save` writes the
 * JPEGs out — the only way to tell a correct decode from a plausible-looking wrong one.
 */

import { createRequire } from 'node:module';
import { encode as encodeJpeg } from 'jpeg-js';
import { codedGeometry, extractParamSets, type CodedGeometry } from '@mega-yfue/eufy-sdk';
import { openHevcDecoder, type HevcDecoder } from './hevc.js';
import { encodingOf, type Encoding } from './video-profile.js';

/** JPEG quality. 85 is the usual "no visible artefacts, half the bytes" point. */
const QUALITY = 85;

/**
 * The longest edge a still is encoded at. Larger pictures are sampled down by a whole-number step.
 *
 * This is a MEMORY bound, not a quality preference. Measured on a 1080p H.265 keyframe, the pipeline
 * peaks at about +60 MB of heap-plus-external, and two thirds of that is the last two stages: an RGBA
 * buffer is four bytes a pixel (8.3 MB at 1080p) and `jpeg-js` allocates several times over on top. At
 * 1280 a 1080p frame is stepped to 960x540 and those stages cost a quarter as much, which is the
 * difference between a snapshot and an app killed on the memory limit — something this app has already
 * been measured doing. 720p and below pass through untouched.
 */
const MAX_DIMENSION = 1280;

/**
 * Whether a decoder here can handle what this stream says it is.
 *
 * H.265 is unconditional: the HEVC decoder covers the Main profile these cameras use, and reads the
 * conformance window itself. H.264 is Broadway's, and Broadway targets Constrained Baseline — plain
 * Baseline is a superset it also handles. CABAC is the disqualifier: it is Main-and-above only, and its
 * absence is what "baseline" means in practice. An unread profile (`undefined`) is a no; guessing is
 * exactly the mistake that turns into a wrong picture rather than an error.
 */
export function supportedBy(encoding: Encoding | undefined): boolean {
  if (!encoding) return false;
  if (encoding.codec === 'h265') return true;
  if (encoding.codec !== 'h264') return false;
  return encoding.profile.includes('Baseline') && encoding.entropy !== 'CABAC';
}

/**
 * The stream is one no decoder here may be given.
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
  return `${what} — the in-process decoders handle H.265, and H.264 Baseline without CABAC`;
}

/**
 * A planar 4:2:0 picture as a decoder hands it over, plus the window of it that is the picture.
 *
 * The two decoders answer differently and this is what reconciles them. Broadway returns ONE
 * macroblock-aligned I420 buffer and reports its padded size, so its planes are views into that buffer
 * at the coded stride and the window carries the crop. The HEVC decoder returns three tight planes
 * already at the display size, so its strides are the picture's own and the window starts at 0.
 */
export interface Planes {
  y: Uint8Array;
  u: Uint8Array;
  v: Uint8Array;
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
 * Stateful on purpose: ONE INSTANCE PER CAPTURE, and {@link SnapshotDecoder.close} on every exit. A
 * decoder holds parameter sets and a reference picture; the HEVC one also holds WASM memory and
 * accumulates a frame per call, so a reused instance grows without bound. Broadway's asm.js warm-up is
 * likewise paid once per instance rather than once per frame.
 */
export class SnapshotDecoder {
  private broadway?: Broadway;
  private hevc?: HevcDecoder;
  private picture?: Still;
  /** The encoding read off the first keyframe that carried parameter sets. */
  encoding?: Encoding;
  /**
   * The two sizes the stream declares, from the same parameter sets.
   *
   * Read for Broadway, which reports the macroblock-aligned picture and does not crop. The HEVC decoder
   * applies the conformance window itself, so this is not consulted on that path.
   */
  geometry?: CodedGeometry;

  /**
   * Feed one access unit; answer a still once one is complete.
   *
   * Returns `undefined` for a frame that completed no picture — a delta frame before any keyframe, or a
   * keyframe whose first IDR came out partial, which is common on a cold stream. The caller keeps feeding.
   *
   * Async because the HEVC decoder's WASM module is loaded on first use, and only on a stream that turns
   * out to need it: a fleet of Baseline cameras never pays for it.
   *
   * @throws {UnsupportedStreamError} if the stream is one no decoder here may be given.
   */
  async feed(au: Buffer): Promise<Still | undefined> {
    if (!this.encoding) {
      const sets = extractParamSets(au);
      if (!sets) return undefined; // no parameter sets yet — nothing to check, and nothing to decode
      const found = encodingOf(sets);
      if (!found) return undefined;
      this.encoding = found;
      this.geometry = codedGeometry(sets);
      if (!supportedBy(found)) throw new UnsupportedStreamError(found);
    }

    return this.encoding.codec === 'h265' ? await this.decodeHevc(au) : this.decodeH264(au);
  }

  /** Release whatever the decoder holds. Safe to call twice, and required on every exit path. */
  close(): void {
    try {
      this.hevc?.destroy();
    } catch {
      /* the still is what matters; a decoder that will not close is not worth failing a snapshot for */
    }
    this.hevc = undefined;
    this.broadway = undefined;
  }

  private async decodeHevc(au: Buffer): Promise<Still | undefined> {
    this.hevc ??= await openHevcDecoder();
    const picture = this.hevc.decode(au);
    if (!picture) return undefined;
    // Tight planes, already at the display size: the window is the whole picture.
    return toStill({
      y: picture.y,
      u: picture.cb,
      v: picture.cr,
      strideY: picture.width,
      strideC: picture.chromaWidth,
      left: 0,
      top: 0,
      width: picture.width,
      height: picture.height,
    });
  }

  private decodeH264(au: Buffer): Still | undefined {
    this.broadway ??= this.buildBroadway();
    this.picture = undefined;
    this.broadway.decode(new Uint8Array(au));
    return this.picture;
  }

  private buildBroadway(): Broadway {
    const Decoder = loadBroadway();
    const decoder = new Decoder({ rgb: false });
    decoder.onPictureDecoded = (buffer, width, height) => {
      // Guard against a decoder that answers a zero-sized or short buffer rather than not answering:
      // `jpeg-js` would encode the uninitialised tail as noise instead of failing.
      if (!width || !height || buffer.length < width * height * 1.5) return;
      const coded = { width, height };
      this.picture = toStill(planesOfI420(buffer, coded, this.viewOf(coded)));
    };
    return decoder;
  }

  /**
   * The window of a Broadway picture that is the picture.
   *
   * BROADWAY DOES NOT CROP. Its `Player/Decoder` hands back the macroblock-aligned buffer and reports its
   * dimensions; the only cropping in the package is in `YUVCanvas`, which needs a DOM and is not loaded
   * here. Measured against a reference decode of the same access unit, a 1920x1080 Baseline keyframe comes
   * back as 1920x1088 — bit-identical to the reference over the 1080 rows that are the picture, with 8 rows
   * of encoder padding under them.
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
    let settled = false;
    let decoding = false;

    const finish = (still?: Still, err?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      decoder.close();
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
      // A frame arriving mid-decode is DROPPED, not queued. Decoding is the slow part and frames keep
      // coming; queueing them would build a backlog of full-size buffers on a memory-constrained host to
      // no purpose, because only one keyframe is wanted and the next one is a second away.
      if (settled || decoding) return;
      decoding = true;
      decoder
        .feed(frame.data)
        .then((still) => {
          decoding = false;
          if (still) finish(still);
        })
        .catch((err: unknown) => {
          // An unsupported profile, or a decoder that would not load: there is no point waiting for
          // another keyframe, they all say the same thing.
          finish(undefined, err instanceof Error ? err : new Error(String(err)));
        });
    });
  });
}
