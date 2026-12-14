/**
 * A cap on the bytecode size V8's optimizing compiler takes on, set when this module is first imported.
 *
 * Optimizing a large function allocates compiler memory outside the JavaScript heap, and that memory stays
 * resident: process memory rises in steps of tens of MB while the heap stays flat. Under a host that kills an
 * app at a fixed resident-memory limit, the steps decide how close the app idles to that limit. With
 * `--max-optimized-bytecode-size` lowered from V8's default of 61440, a function larger than the cap stays in
 * the baseline tiers instead, and the steps it would have caused do not happen.
 *
 * Applied on import, before any other module of the app has run long enough to be optimized; `app.ts` imports
 * it first for that reason. V8 ignores a flag it does not know rather than throwing, so there is no failure to
 * report.
 */
import { setFlagsFromString } from 'node:v8';

/** The largest bytecode, in bytes, the optimizing compiler takes on. */
export const MAX_OPTIMIZED_BYTECODE_SIZE = 4096;

setFlagsFromString(`--max-optimized-bytecode-size=${MAX_OPTIMIZED_BYTECODE_SIZE}`);
