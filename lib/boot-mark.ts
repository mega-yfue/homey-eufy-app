/**
 * Memory at the moment this app's entry file starts loading, before any of its other imports.
 *
 * Imported first by `app.ts` so it is evaluated first: the gap between this reading and the first line
 * of `onInit` is what loading the SDK and this app's own modules costs, as opposed to what Node and
 * the platform's runtime had already taken.
 */
import { memory } from './memory.js';

export const bootMemory = memory();
