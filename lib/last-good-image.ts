/**
 * A camera image that never renders broken.
 *
 * A Homey camera image is served by a producer Homey calls whenever it draws the tile. That producer
 * can fail — the camera is offline, no push thumbnail has arrived, a still would not decode — and a
 * producer that throws leaves Homey with a broken image. This wraps a producer so it always hands back
 * a valid JPEG:
 *
 *   1. the fresh picture, when the producer returns a bounded JPEG — which is also cached as the last
 *      good one;
 *   2. else the last good picture this image served;
 *   3. else a "No image" placeholder.
 *
 * The last-good cache is what the sibling consumer on this SDK (homebridge-eufy-security) keeps per
 * camera, and for the same reason: a momentary capture failure should not blank a tile that showed a
 * real picture a second ago.
 */

import { PLACEHOLDER_UNAVAILABLE_JPEG } from './placeholder-image.js';

/** A JPEG larger than this is refused as last-good — a runaway producer must not be cached. */
const MAX_JPEG_BYTES = 10 * 1024 * 1024;

/**
 * Whether a buffer is a bounded JPEG.
 *
 * Both ends are checked — the SOI marker (`FF D8 FF`) at the start and the EOI marker (`FF D9`) at the
 * end — so a truncated capture or an error page returned instead of a throw is refused, not cached; the
 * size cap keeps a corrupt or runaway payload out too. This is the sibling SDK consumer's exact check.
 * Cheap on purpose: it runs on every render.
 */
export function isBoundedJpeg(buf: unknown, maxBytes = MAX_JPEG_BYTES): buf is Buffer {
  return (
    Buffer.isBuffer(buf) &&
    buf.length > 5 &&
    buf.length <= maxBytes &&
    buf[0] === 0xff &&
    buf[1] === 0xd8 &&
    buf[2] === 0xff &&
    buf[buf.length - 2] === 0xff &&
    buf[buf.length - 1] === 0xd9
  );
}

export interface LastGoodImageOptions {
  /** Produce a fresh picture. May throw, time out, or return something that is not a JPEG. */
  produce: () => Promise<unknown>;
  /**
   * The placeholder to serve when there is no fresh picture and none cached. A resolver, not a fixed
   * buffer, so the caller can pick which one by why there is nothing to show — camera off, device
   * offline, or simply no image. Defaults to the "No image" placeholder.
   */
  placeholder?: () => Buffer;
  /** Report why a fresh picture was not used. Optional. */
  log?: (...args: unknown[]) => void;
}

export class LastGoodImage {
  private lastGood?: Buffer;
  private readonly produce: LastGoodImageOptions['produce'];
  private readonly placeholder: () => Buffer;
  private readonly log?: LastGoodImageOptions['log'];

  constructor(options: LastGoodImageOptions) {
    this.produce = options.produce;
    this.placeholder = options.placeholder ?? (() => PLACEHOLDER_UNAVAILABLE_JPEG);
    this.log = options.log;
  }

  /**
   * The picture to serve now: fresh if it can be produced, else the last good one, else the placeholder.
   *
   * Never throws — an image producer that throws is exactly what this exists to absorb.
   */
  async get(): Promise<Buffer> {
    try {
      const fresh = await this.produce();
      if (isBoundedJpeg(fresh)) {
        this.lastGood = fresh;
        // A picture arrived, so the next failure is news again.
        this.reported = undefined;
        return fresh;
      }
      this.report('unusable', 'image producer returned no usable JPEG; serving the last good image');
    } catch (err) {
      this.report(reasonOf(err), 'image producer failed; serving the last good image', err);
    }
    return this.lastGood ?? this.placeholder();
  }

  /** Why the last render did not produce a picture, while it keeps being the same why. */
  private reported?: string;

  /**
   * Say why there is no fresh picture — ONCE, while the reason does not change.
   *
   * Homey calls an image's producer on every render of the tile, and a camera that simply has not
   * been triggered yet fails every one of them the same way: "No stored snapshot is available" is a
   * camera with nothing to show, not a fault, and an eight-line stack per render, per dashboard
   * buries the log it is printed in. The first one says everything the hundredth would; a DIFFERENT
   * reason, or a failure after a good picture, is reported again.
   */
  private report(reason: string, message: string, ...args: unknown[]): void {
    if (this.reported === reason) return;
    this.reported = reason;
    this.log?.(`${message} (while this keeps happening it is not logged again)`, ...args);
  }

  /** Whether a real picture has been served and cached — the tile is not on the placeholder. */
  get hasLastGood(): boolean {
    return this.lastGood !== undefined;
  }
}

/** What makes two failures the same failure: the error's kind and what it said. */
function reasonOf(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}

