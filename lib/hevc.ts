/**
 * The H.265 decoder — `@hevcjs/core`'s WebAssembly build, loaded into Node.
 *
 * eufy's cameras stream H.265, which Broadway cannot touch: it is a build of Android's H.264 decoder
 * and HEVC is a different codec, not a profile of one. This is the second decoder, and the reason the
 * app can take a snapshot off those cameras at all without spawning a binary.
 *
 * 261 KB of WASM, MIT, and measured **bit-exact** against `ffmpeg`'s own decode of the same access
 * unit. It returns TIGHT planes at the display size — the conformance window is already applied — so
 * unlike Broadway there is nothing to crop here.
 *
 * **The cost is memory, and it is the thing to watch.** Creating a decoder for a 1080p stream commits
 * about 23 MB of WASM heap, and it is not given back: a WebAssembly memory grows and never shrinks, so
 * `destroy()` releases the instance and the process keeps the high-water mark. That is why a decoder is
 * built per capture and torn down immediately, and why `lib/snapshot.ts` bounds what it encodes rather
 * than converting a 1080p frame at full size. See `docs/investigations/in-process-decoders.md` for the
 * measured envelope.
 *
 * **One decoder per capture is mandatory, not tidiness.** `decode()` accumulates: called twice on one
 * instance it answers two frames, three times three, and the memory climbs with them.
 */

import { readFileSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import { Module } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { toStill, type Still } from './still.js';

/**
 * How long one access unit may take in the worker before the capture gives up on it.
 *
 * Generous: a 1080p H.265 keyframe measures 64-93 ms, and the first decode of a capture also pays for
 * the module load. This is a deadlock guard, not a performance budget — a capture holds a live P2P
 * stream open while it waits, so the one thing it must never do is wait forever.
 */
const WORKER_DECODE_TIMEOUT_MS = 10_000;

/**
 * One decoded picture: tight I420 planes at the display size.
 *
 * The planes come back as **`Uint16Array`** — verified at runtime, 1920×1080 elements in a 4 MB buffer —
 * even though this fleet's streams are 8-bit and every sample is 0–255. That is the package's own
 * choice, presumably so 10-bit content needs no second shape. It was declared `Uint8Array` here and
 * nothing caught it, because the declaration is this app's, not the package's: `@hevcjs/core` ships no
 * types, so TypeScript checked the claim against the claim. Widened rather than corrected to one of
 * them, since a consumer must not assume either.
 */
export interface HevcPicture {
  y: Uint8Array | Uint16Array;
  cb: Uint8Array | Uint16Array;
  cr: Uint8Array | Uint16Array;
  width: number;
  height: number;
  chromaWidth: number;
  chromaHeight: number;
}

/**
 * Access unit in, JPEG out — the seam `lib/snapshot.ts` holds, and deliberately NOT "picture out".
 *
 * The unit of work is the whole pipeline, decode AND encode, because the whole pipeline is what has to
 * happen somewhere disposable. A seam that handed back planes would put the encode in the caller's
 * thread, and the encode is not cheap: a 1080p picture is ~6 MB of planes, the RGBA buffer another 2,
 * and the encoder allocates over that again. Measured end to end, keeping it in the parent left five
 * captures climbing 80 → 175 MB even with the decode already in a worker. Moving it across put ~55 KB
 * on the wire instead, and that is what settles.
 */
export interface AsyncStillDecoder {
  decode(au: Buffer): Promise<Still | undefined>;
  destroy(): void | Promise<void>;
}

/**
 * A decoded picture as a JPEG, sampled down.
 *
 * The HEVC decoder returns TIGHT planes already at the display size — it applies the conformance window
 * itself — so the window here is the whole picture and there is nothing to crop.
 */
export function stillOfHevcPicture(picture: HevcPicture): Still {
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

/** What crosses back from the worker. `Buffer` is not structured-cloneable, so the JPEG travels raw. */
export interface WireStill {
  jpeg: Uint8Array;
  width: number;
  height: number;
}

/** A decoder instance, which owns WASM memory until {@link HevcDecoder.destroy} is called. */
export interface HevcDecoder {
  /** Decode one access unit; `undefined` when it completed no picture. */
  decode(au: Buffer): HevcPicture | undefined;
  destroy(): void;
}

/** The package's own decoder class, which ships no types this app can name structurally. */
interface HevcDecoderClass {
  create(options?: Record<string, unknown>): Promise<{
    decode(data: Uint8Array): { frames: HevcPicture[] };
    destroy(): void;
  }>;
}

/**
 * The two `node:module` internals this needs, named rather than cast away.
 *
 * Neither is in `@types/node`, because neither is public API. Declaring their shape here keeps the call
 * sites typechecked and puts the dependency on a Node internal in ONE place, where it is documented.
 */
interface CjsModule {
  filename: string;
  paths: string[];
  exports: unknown;
  _compile(code: string, filename: string): void;
}
interface CjsModuleConstructor {
  new (id: string, parent: undefined): CjsModule;
  _nodeModulePaths(from: string): string[];
}

/**
 * Compile the package's emscripten glue as CommonJS, which is the only way it loads.
 *
 * `@hevcjs/core` declares `"type": "module"`, but `wasm/hevc-decode.js` inside it is CommonJS — it calls
 * `require("node:fs")` and reads `__dirname` to find its own `.wasm`. So Node's ESM loader cannot run it
 * (there is no `module.exports` to bind) and `require()` cannot either (the package type wins, and it is
 * then parsed as ESM). `new Function` and `vm.compileFunction` both get far enough to hand back the
 * factory and then fail INSIDE it, on that `require`, with `ERR_AMBIGUOUS_MODULE_SYNTAX`.
 *
 * `Module.prototype._compile` is what compiles a source string as CommonJS with a real `require`,
 * `__dirname` and `__filename`, which is exactly what the glue needs and nothing else provides. It is a
 * Node internal; it is also what every source-transform loader in the ecosystem uses, and the failure
 * mode if it ever changes is loud (no decoder, logged) rather than a wrong picture.
 *
 * The result is published on `globalThis.HEVCDecoderModule`, which is the hook the package's own
 * `create()` looks for first — so nothing here reaches into its internals.
 */
function loadGlue(): void {
  const globals = globalThis as unknown as Record<string, unknown>;
  if (globals.HEVCDecoderModule) return;
  const wasmDir = join(dirname(fileURLToPath(import.meta.resolve('@hevcjs/core'))), 'wasm');
  const gluePath = join(wasmDir, 'hevc-decode.js');
  const Cjs = Module as unknown as CjsModuleConstructor;
  const glue = new Cjs(gluePath, undefined);
  glue.filename = gluePath;
  glue.paths = Cjs._nodeModulePaths(wasmDir);
  glue._compile(readFileSync(gluePath, 'utf8'), gluePath);
  const exported = glue.exports as { default?: unknown };
  globals.HEVCDecoderModule = exported.default ?? glue.exports;
}

/**
 * Open a decoder. One per capture — see the note on accumulation above.
 *
 * @throws if the WASM module cannot be loaded, which the caller treats as "no snapshot for this camera"
 * rather than as a device fault.
 */
export async function openHevcDecoder(): Promise<HevcDecoder> {
  loadGlue();
  const { HEVCDecoder } = (await import('@hevcjs/core')) as unknown as { HEVCDecoder: HevcDecoderClass };
  const decoder = await HEVCDecoder.create();
  return {
    decode(au: Buffer): HevcPicture | undefined {
      const { frames } = decoder.decode(new Uint8Array(au));
      return frames[frames.length - 1];
    },
    destroy(): void {
      decoder.destroy();
    },
  };
}

/**
 * A decoder that runs in its own thread, and gives its memory back when it is destroyed.
 *
 * **Use this one.** {@link openHevcDecoder} decodes in the caller's thread, where the WebAssembly heap it
 * grows is never returned: measured, five captures took a bare Node from 46 MB to 160 — the Homey Pro
 * forced stop — and reusing one decoder is worse, not better. `Worker.terminate()` returns the isolate
 * and its WASM memory to the OS, which is the only thing measured to settle. The in-process door stays
 * open because the tests and `tools/probe-snapshot.ts` want a decoder without a thread, and because a
 * caller that already runs in a worker should not start another.
 *
 * The worker is built on the first decode, not here: a capture that fails before feeding an access unit
 * should not have paid for a thread.
 */
export function openHevcDecoderInWorker(opts: { timeoutMs?: number } = {}): AsyncStillDecoder {
  const timeoutMs = opts.timeoutMs ?? WORKER_DECODE_TIMEOUT_MS;
  let worker: Worker | undefined;
  let seq = 0;
  /** Replies are matched by sequence, never assumed to arrive in order or at all. */
  const pending = new Map<number, { resolve: (s: Still | undefined) => void; reject: (e: Error) => void }>();

  const fail = (error: Error): void => {
    for (const { reject } of pending.values()) reject(error);
    pending.clear();
  };

  const start = (): Worker => {
    // `new URL(..., import.meta.url)` rather than a path: this file is loaded from `.homeybuild` in the
    // app bundle and from `lib/` in a test, and the worker sits beside it in both.
    const w = new Worker(new URL('./hevc-worker.js', import.meta.url));
    w.on('message', (reply: { seq: number; still?: WireStill; error?: string }) => {
      const waiter = pending.get(reply.seq);
      if (!waiter) return;
      pending.delete(reply.seq);
      if (reply.error) waiter.reject(new Error(reply.error));
      else if (!reply.still) waiter.resolve(undefined);
      else waiter.resolve({ ...reply.still, jpeg: Buffer.from(reply.still.jpeg) });
    });
    // A worker that dies mid-capture must fail the callers waiting on it rather than hang them: the
    // capture has a live P2P stream open, and a promise that never settles holds it forever.
    w.on('error', (e) => fail(e instanceof Error ? e : new Error(String(e))));
    w.on('exit', (code) => fail(new Error(`hevc worker exited (${code}) before answering`)));
    return w;
  };

  return {
    async decode(au: Buffer): Promise<Still | undefined> {
      worker ??= start();
      const id = ++seq;
      return await new Promise<Still | undefined>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`hevc worker did not answer within ${timeoutMs}ms`));
        }, timeoutMs);
        pending.set(id, {
          resolve: (p) => {
            clearTimeout(timer);
            resolve(p);
          },
          reject: (e) => {
            clearTimeout(timer);
            reject(e);
          },
        });
        // The access unit is copied rather than transferred: the caller owns it and may still be
        // parsing parameter sets out of it. Both directions are kilobytes now — the pictures never
        // leave the worker — so neither crossing is worth a transfer list.
        worker!.postMessage({ seq: id, au: new Uint8Array(au) });
      });
    },

    /**
     * Terminate the thread. This is the whole point of the class — it is what returns the memory.
     *
     * Idempotent and never throws: it is called on every exit path of a capture, including ones that
     * are already failing, and a decoder that will not close is not worth failing a snapshot for.
     */
    async destroy(): Promise<void> {
      const w = worker;
      worker = undefined;
      fail(new Error('hevc worker destroyed'));
      if (!w) return;
      try {
        await w.terminate();
      } catch {
        /* already gone */
      }
    },
  };
}
