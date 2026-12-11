/**
 * A still from a live keyframe, decoded by `ffmpeg` in a process that is not this one.
 *
 * The app opens a live P2P stream, takes the first access unit that carries parameter sets, and hands
 * it to a child: Annex-B in on stdin, JPEG out on stdout. Nothing touches the disk and this process
 * holds kilobytes at each end — measured, a capture costs it about a megabyte
 * (`docs/investigations/in-process-decoders.md`).
 *
 * There were in-process decoders here — a WASM H.265 decoder in a worker thread, and Broadway for
 * H.264 Baseline — and they are gone. They cost ~50 MB a capture, which did not fit under a Homey
 * Pro's forced stop, and between them they covered less than `ffmpeg` does alone: H.264 High with
 * CABAC is on this fleet and neither could touch it.
 *
 * **The cost is that a host which cannot run a binary has no snapshot at all.** Homey Cloud spawns
 * nothing, ever, so there is no Snapshot image there. That is the trade for one decoder instead of
 * three, taken deliberately.
 *
 * There is no probe for this any more. Checking a decode against a real account means running this
 * module against one directly, and looking at the JPEG: a plausible-looking wrong picture and a
 * correct one are indistinguishable from a return code.
 */

import { extractParamSets } from "@mega-yfue/eufy-sdk";
import { MAX_DIMENSION, type Still } from "./still.js";
import { decodeStill, resolveFfmpeg, type Log } from "./ffmpeg.js";
import { encodingOf, type Encoding } from "./video-profile.js";

export type { Still } from "./still.js";

/**
 * The stream is one this app cannot decode.
 *
 * Its own class because the caller's response differs from every other failure: a timeout or an
 * offline camera is worth retrying on the next snapshot, while this is a property of the stream and
 * the host together, and every keyframe after this one will say the same thing. Only this one is
 * remembered.
 */
export class UnsupportedStreamError extends Error {
  constructor(readonly encoding: Encoding | undefined) {
    super(refusalFor(encoding));
    this.name = "UnsupportedStreamError";
  }
}

/** Why a stream could not be decoded here, in words a log line can carry. */
export function refusalFor(encoding: Encoding | undefined): string {
  if (!encoding) return "no parameter sets in the keyframe";
  if (encoding.codec === "av1")
    return "AV1 — raw AV1 is a stream of OBUs, which nothing here demuxes";
  const what = [
    encoding.codec.toUpperCase(),
    encoding.profile,
    encoding.entropy,
  ]
    .filter(Boolean)
    .join(" ");
  return `${what} — this host has no ffmpeg, and there is no decoder in this process`;
}

export class SnapshotDecoder {
  /**
   * @param ffmpeg the binary to decode with, from {@link resolveFfmpeg}, or nothing to decode in this
   * process. Passed in rather than resolved here on purpose: resolving it can mean a 57 MB download,
   * and doing that from inside {@link feed} would hold a live camera stream open for the duration.
   * {@link captureStill} settles it before it opens anything.
   */
  constructor(private readonly ffmpeg?: string) {}

  /** The encoding read off the first keyframe that carried parameter sets. */
  encoding?: Encoding;

  /**
   * Feed one access unit; answer a still once one is complete.
   *
   * Returns `undefined` for a frame that completed no picture — a delta frame before any keyframe, or a
   * keyframe whose first IDR came out partial, which is common on a cold stream. The caller keeps feeding.
   *
   * Async because the decode is a child process: the access unit goes out on its stdin and the JPEG
   * comes back on its stdout.
   *
   * @throws {UnsupportedStreamError} if the stream is one no decoder here may be given.
   */
  async feed(au: Buffer): Promise<Still | undefined> {
    // Every decode is a fresh `ffmpeg`, so a unit without its own parameter sets can never become a
    // picture — and after a keyframe that yielded none, every delta frame behind it used to spawn one.
    const sets = extractParamSets(au);
    if (!sets) return undefined;
    if (!this.encoding) {
      const found = encodingOf(sets);
      if (!found) return undefined;
      this.encoding = found;
      // A refusal is about the HOST as much as the stream: with an `ffmpeg` every profile of both
      // codecs decodes, and without one nothing does. AV1 is refused either way — `ffmpeg` can decode
      // it, but raw AV1 is a stream of OBUs rather than Annex-B and the demuxer differs, and nothing
      // here has ever seen one of these cameras send it.
      if (!this.ffmpeg || found.codec === "av1")
        throw new UnsupportedStreamError(found);
    }
    if (this.encoding.codec === "av1") return undefined;
    return decodeStill(this.ffmpeg!, au, MAX_DIMENSION, this.encoding.codec);
  }

  /** Nothing is held in this process, so there is nothing to release. Kept for the caller's shape. */
  close(): void {}
}

export interface LiveFrame {
  keyframe: boolean;
  data: Buffer;
  /** The elementary stream's codec as the SDK sniffed it (`h264`, `h265`, `av1`). */
  codec?: string;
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
  on(event: "video", listener: (frame: LiveFrame) => void): unknown;
  on(event: "error", listener: (err: Error) => void): unknown;
  on(event: "stop", listener: () => void): unknown;
  on(event: "budget", listener: (notice: BudgetNotice) => void): unknown;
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
      else reject(err ?? new Error("no still"));
    };
    const timer = setTimeout(
      () => finish(undefined, new Error("no decodable keyframe in time")),
      timeoutMs,
    );

    stream.on("error", (err) => finish(undefined, err));
    stream.on("video", (frame) => {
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
          finish(
            undefined,
            err instanceof Error ? err : new Error(String(err)),
          );
        });
    });
  });
}
