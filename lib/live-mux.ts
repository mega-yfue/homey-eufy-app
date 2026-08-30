/**
 * Raw NALUs → fMP4 fragments, through jmuxer — the muxer with a track record.
 *
 * The default HLS path used the SDK's `recordFragments()`, whose fragments come from the SDK's own
 * dependency-free muxer. Homey fetched its playlist and a segment, decoded, and gave up within two
 * seconds — every time, with nothing wrong visible at the transport. The one component in that chain
 * never validated against a real player is that muxer; jmuxer fed the same kind of stream IS
 * validated, by the previous app's years in the field. So this path takes the SDK's `live()` feed —
 * raw Annex-B access units with keyframe flags — and muxes here.
 *
 * Segmenting is GOP-at-a-time: frames buffer until the next keyframe, then the whole group is fed as
 * one chunk, which makes jmuxer emit one `moof`+`mdat` for it — one HLS segment per GOP, each
 * starting on a keyframe, which is what a live playlist wants. Feeding per-frame instead would make
 * a fragment per frame and turn the three-fragment window into a fifth of a second of video.
 *
 * Two package quirks, both handled in {@link loadJmuxer}: jmuxer declares `"type": "module"` around
 * a UMD bundle, so importing it exports nothing and assigns `JMuxer` to `globalThis`; and its flush
 * interval keeps the process alive, so `flushingTime: 0` and an explicit `destroy()` on close.
 */

import type { LiveSource } from './snapshot.js';

/** What the media server hands `CameraSource.open` — the same shape `recordFragments` feeds. */
export interface MuxHandlers {
  onInit: (data: Buffer) => void;
  onFragment: (data: Buffer, duration: number) => void;
  onEnd: () => void;
  onError: (err: unknown) => void;
}

/** The jmuxer surface this uses. The class carries no types of its own. */
interface Jmuxer {
  feed(chunk: { video: Uint8Array; duration?: number }): void;
  destroy(): void;
}

type JmuxerCtor = new (opts: {
  mode: 'video';
  fps: number;
  debug: boolean;
  flushingTime: number;
  onData: (data: Uint8Array) => void;
  onError?: (err: unknown) => void;
}) => Jmuxer;

/** Cached constructor — the import has a global side effect, so it runs once. */
let ctor: JmuxerCtor | undefined;

async function loadJmuxer(): Promise<JmuxerCtor> {
  if (ctor) return ctor;
  // The package's `"type": "module"` makes Node parse its UMD bundle as ESM: the `module.exports`
  // branch never runs and the bundle falls through to assigning `globalThis.JMuxer`. So the import
  // is for its side effect, and the constructor is read off the global it left behind.
  await import('jmuxer');
  const found = (globalThis as Record<string, unknown>).JMuxer as JmuxerCtor | undefined;
  if (!found) throw new Error('jmuxer did not register itself');
  return (ctor = found);
}

/** Longest a segment may grow while no keyframe arrives, so a stalled GOP cannot buffer unbounded. */
const MAX_GOP_MS = 6_000;

/** Frame pacing outside anything plausible is clamped — a wall-clock hiccup must not stretch a segment. */
const MIN_FRAME_MS = 10;
const MAX_FRAME_MS = 500;

/**
 * Open a camera's live feed and serve it as fMP4 fragments.
 *
 * Returns the closer. Everything before the first keyframe is dropped — a GOP can only start on
 * one — and the muxer is only constructed once there is something to feed it.
 */
export async function openLiveMux(
  open: () => Promise<LiveSource>,
  handlers: MuxHandlers,
  fps = 15,
): Promise<() => Promise<void> | void> {
  const Ctor = await loadJmuxer();
  const stream = await open();

  let initSent = false;
  let pending = Buffer.alloc(0); // init boxes can arrive across chunks; fragments are one chunk each
  const muxer = new Ctor({
    mode: 'video',
    fps,
    debug: false,
    flushingTime: 0, // no timer: fragments are emitted per feed, and the interval would pin the process
    onData: (data) => {
      const chunk = Buffer.from(data);
      if (!initSent) {
        pending = Buffer.concat([pending, chunk]);
        // The init is `ftyp`+`moov`; the first `moof` marks the start of media.
        if (boxType(chunk) === 'moof') {
          const init = pending.subarray(0, pending.length - chunk.length);
          if (init.length) handlers.onInit(Buffer.from(init));
          initSent = true;
          emit(chunk);
        }
        return;
      }
      emit(chunk);
    },
    onError: (err) => handlers.onError(err),
  });

  // One fragment per GOP: media chunks accumulate here and flush when the NEXT keyframe arrives.
  let segment: Buffer[] = [];
  let segmentStartedAt = 0;

  function emit(mediaChunk: Buffer): void {
    segment.push(mediaChunk);
  }

  function flushSegment(now: number): void {
    if (!segment.length) return;
    const duration = Math.max(0.2, (now - segmentStartedAt) / 1000);
    handlers.onFragment(Buffer.concat(segment), duration);
    segment = [];
  }

  // Frames buffer until the group is closed by the next keyframe, then feed as ONE chunk so the
  // muxer emits one moof for the group.
  let group: Buffer[] = [];
  let groupStartedAt = 0;
  let lastFrameAt = 0;
  let sawKeyframe = false;

  function feedGroup(now: number): void {
    if (!group.length) return;
    const duration = Math.min(MAX_GOP_MS, Math.max(MIN_FRAME_MS, now - groupStartedAt));
    try {
      muxer.feed({ video: new Uint8Array(Buffer.concat(group)), duration });
    } catch (err) {
      handlers.onError(err);
    }
    group = [];
    flushSegment(now);
    segmentStartedAt = now;
  }

  stream.on('video', (frame) => {
    const now = Date.now();
    if (!sawKeyframe) {
      if (!frame.keyframe) return; // nothing before the first keyframe can decode
      sawKeyframe = true;
      groupStartedAt = now;
      segmentStartedAt = now;
    } else if (frame.keyframe || now - groupStartedAt >= MAX_GOP_MS) {
      feedGroup(now);
      groupStartedAt = now;
    }
    void lastFrameAt;
    lastFrameAt = now;
    group.push(frame.data);
  });

  stream.on('error', (err) => handlers.onError(err));

  let closed = false;
  return () => {
    if (closed) return;
    closed = true;
    try {
      stream.stop();
    } catch {
      /* stopping is best-effort on the way out */
    }
    try {
      muxer.destroy();
    } catch {
      /* likewise */
    }
    handlers.onEnd();
  };
}

/** The four-char type of the first box in a buffer, or `undefined` if it is too short to say. */
export function boxType(buffer: Buffer): string | undefined {
  return buffer.length >= 8 ? buffer.subarray(4, 8).toString('latin1') : undefined;
}
