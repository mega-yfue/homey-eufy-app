/**
 * The HEVC decode, in a thread that is thrown away afterwards.
 *
 * This is the whole of what runs off the main thread, and it runs the ENCODE too — see
 * {@link AsyncStillDecoder}. Decoding here and encoding in the parent was measured and does not settle:
 * a 1080p picture is about 6 MB of planes, and handing those back moves the expensive half of the
 * pipeline into the process that has to survive. What crosses back instead is a ~55 KB JPEG.
 *
 * A WebAssembly memory grows and is never returned, so the memory this thread commits is only given
 * back when the thread ends. `Worker.terminate()` in `lib/hevc.ts` is what ends it, on every exit path
 * of a capture.
 *
 * The module graph is kept to `./hevc.js` and the vendored encoder on purpose: every module this file
 * reaches is loaded a second time, in a second isolate, and the SDK and the Homey runtime have no
 * business here.
 */

import { parentPort } from 'node:worker_threads';
import { openHevcDecoder, stillOfHevcPicture, type HevcDecoder, type WireStill } from './hevc.js';

/** One access unit to decode. `seq` is the caller's, echoed back — replies are never assumed in order. */
export interface DecodeRequest {
  seq: number;
  au: Uint8Array;
}

/** The answer: a still, nothing (no picture completed), or the reason it failed. */
export interface DecodeReply {
  seq: number;
  still?: WireStill;
  error?: string;
}

if (!parentPort) throw new Error('hevc-worker must be run as a worker thread');
const port = parentPort;

/**
 * One decoder for the life of the thread.
 *
 * `decode()` accumulates, so a long-lived decoder is the wrong thing on a long-lived process — but this
 * thread is torn down after the capture that started it, and building a second decoder inside it would
 * only add a second WASM heap to the one already being discarded.
 */
let decoder: HevcDecoder | undefined;

port.on('message', (request: DecodeRequest) => {
  void (async () => {
    try {
      decoder ??= await openHevcDecoder();
      const picture = decoder.decode(Buffer.from(request.au));
      // No picture is a normal answer, not a failure: a cold stream commonly completes nothing on its
      // first access units, and the caller keeps feeding.
      if (!picture) {
        port.postMessage({ seq: request.seq } satisfies DecodeReply);
        return;
      }
      const still = stillOfHevcPicture(picture);
      port.postMessage({
        seq: request.seq,
        still: { jpeg: still.jpeg, width: still.width, height: still.height },
      } satisfies DecodeReply);
    } catch (e) {
      // Errors are reported, never thrown out of the handler: an uncaught throw here kills the thread,
      // and the caller is holding a live P2P stream open waiting for this reply.
      port.postMessage({
        seq: request.seq,
        error: e instanceof Error ? e.message : String(e),
      } satisfies DecodeReply);
    }
  })();
});
