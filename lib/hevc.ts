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
import { Module } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** One decoded picture: tight I420 planes at the display size. */
export interface HevcPicture {
  y: Uint8Array;
  cb: Uint8Array;
  cr: Uint8Array;
  width: number;
  height: number;
  chromaWidth: number;
  chromaHeight: number;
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
