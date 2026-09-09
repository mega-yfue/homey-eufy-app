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
import { codedGeometry, extractParamSets, type CodedGeometry } from '@mega-yfue/eufy-sdk';
import {
  openHevcDecoder,
  openHevcDecoderInWorker,
  stillOfHevcPicture,
  type AsyncStillDecoder,
  type HevcDecoder,
} from './hevc.js';
import { encodingOf, type Encoding } from './video-profile.js';
import { MAX_DIMENSION, planesOfI420, toStill, type Rect, type Size, type Still } from './still.js';
import { decodeStill, resolveFfmpeg, type Log } from './ffmpeg.js';

export { planesOfI420, toStill } from './still.js';
export type { Planes, Rect, Size, Still } from './still.js';

/**
 * Whether the IN-PROCESS decoders can handle what this stream says it is.
 *
 * Not the app's answer any more, only the fallback's: an `ffmpeg` child decodes every profile of both
 * codecs, so a stream this refuses is still captured wherever one can be had. See {@link SnapshotDecoder}.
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
/**
 * How an H.265 decoder is obtained. Injectable, and the default is the one that must ship.
 *
 * The worker is not an optimisation: decoding in the app's own thread does not settle, because a
 * WebAssembly heap grows and is never returned (`lib/hevc.ts`). The seam exists so a test can decode
 * without a thread — a worker resolves a sibling `.js` that only exists in a build — and so
 * `tools/probe-snapshot.ts` can measure one path against the other. Nothing else should use it.
 */
export type HevcDecoderFactory = () => AsyncStillDecoder;
let hevcFactory: HevcDecoderFactory = () => openHevcDecoderInWorker();

/** Swap the decoder source. Call with no argument to put the shipping one back. */
export function useHevcDecoder(replacement?: HevcDecoderFactory): void {
  hevcFactory = replacement ?? (() => openHevcDecoderInWorker());
}

/**
 * The in-process decoder, for a caller that has no thread to spare — tests, and `tools/probe-snapshot.ts`.
 *
 * Same pipeline, same output, all of it in the calling thread. **Not for the app**: the WASM heap it
 * grows is never returned, and five captures on it were measured taking a bare Node from 46 MB to the
 * Homey Pro's forced-stop threshold.
 */
export const inProcessHevcDecoder: HevcDecoderFactory = () => {
  let opened: Promise<HevcDecoder> | undefined;
  return {
    async decode(au: Buffer) {
      opened ??= openHevcDecoder();
      const picture = (await opened).decode(au);
      return picture && stillOfHevcPicture(picture);
    },
    async destroy() {
      (await opened)?.destroy();
    },
  };
};

export class SnapshotDecoder {
  /**
   * @param ffmpeg the binary to decode with, from {@link resolveFfmpeg}, or nothing to decode in this
   * process. Passed in rather than resolved here on purpose: resolving it can mean a 57 MB download,
   * and doing that from inside {@link feed} would hold a live camera stream open for the duration.
   * {@link captureStill} settles it before it opens anything.
   */
  constructor(private readonly ffmpeg?: string) {}

  private broadway?: Broadway;
  private hevc?: AsyncStillDecoder;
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
      // Refused only when the in-process decoders are what will run. `ffmpeg` takes every profile of
      // both codecs, so a High-with-CABAC stream is a capture on a host that has one and a refusal on
      // a host that does not — a property of the host, which is why it is not decided here alone.
      // Refused only when the in-process decoders are what will run. `ffmpeg` takes every profile of
      // both codecs, so a High-with-CABAC stream is a capture on a host that has one and a refusal on
      // a host that does not. AV1 is left out deliberately: `ffmpeg` can decode it, but raw AV1 is a
      // stream of OBUs rather than Annex-B and the demuxer differs, and nothing here has ever seen one
      // of these cameras send it.
      if (!this.decodesExternally(found) && !supportedBy(found)) {
        throw new UnsupportedStreamError(found);
      }
    }

    if (this.decodesExternally(this.encoding)) {
      return decodeStill(this.ffmpeg!, au, MAX_DIMENSION, this.encoding.codec as 'h264' | 'h265');
    }
    return this.encoding.codec === 'h265' ? await this.decodeHevc(au) : this.decodeH264(au);
  }

  /** Release whatever the decoder holds. Safe to call twice, and required on every exit path. */
  close(): void {
    try {
      // Terminating the worker is what releases the memory, and it is asynchronous — deliberately not
      // awaited. `close()` is called on paths that are already failing and from callers that cannot
      // become async; the termination completes on its own, and a caller waiting for it would gain
      // nothing but a reason to hang.
      void this.hevc?.destroy();
    } catch {
      /* the still is what matters; a decoder that will not close is not worth failing a snapshot for */
    }
    this.hevc = undefined;
    this.broadway = undefined;
  }

  /** Whether this stream goes to the child rather than to a decoder in this process. */
  private decodesExternally(encoding: Encoding): boolean {
    return Boolean(this.ffmpeg) && encoding.codec !== 'av1';
  }

  private async decodeHevc(au: Buffer): Promise<Still | undefined> {
    // In a worker, because the decode is what kills the app otherwise: a WebAssembly heap grows and is
    // never returned, so in-process captures climb until the platform stops the app. See lib/hevc.ts.
    this.hevc ??= hevcFactory();
    return await this.hevc.decode(au);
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
export async function captureStill(
  open: () => Promise<LiveSource>,
  timeoutMs = 20_000,
  log: Log = () => {},
): Promise<Still> {
  // Before the stream, not during it. The first call on a host fetches ~57 MB, and a camera held open
  // while that happens is a battery and a media session spent on waiting.
  const decoder = new SnapshotDecoder(await resolveFfmpeg(log));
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
