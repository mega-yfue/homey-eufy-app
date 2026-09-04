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

import { PLACEHOLDER_JPEG } from './placeholder-image.js';

/** A JPEG larger than this is refused as last-good — a runaway producer must not be cached. */
const MAX_JPEG_BYTES = 8 * 1024 * 1024;

/**
 * Whether a buffer is a bounded JPEG.
 *
 * The SOI marker (`FF D8 FF`) is enough to tell a real still from an error page or an empty buffer a
 * producer returned instead of throwing, and the size cap keeps a corrupt or runaway payload out of
 * the cache. Cheap on purpose: it runs on every render.
 */
export function isBoundedJpeg(buf: unknown, maxBytes = MAX_JPEG_BYTES): buf is Buffer {
  return (
    Buffer.isBuffer(buf) &&
    buf.length >= 3 &&
    buf.length <= maxBytes &&
    buf[0] === 0xff &&
    buf[1] === 0xd8 &&
    buf[2] === 0xff
  );
}

export interface LastGoodImageOptions {
  /** Produce a fresh picture. May throw, time out, or return something that is not a JPEG. */
  produce: () => Promise<unknown>;
  /** The placeholder to serve when there is no fresh picture and none cached. Defaults to "No image". */
  placeholder?: Buffer;
  /** Report why a fresh picture was not used. Optional. */
  log?: (...args: unknown[]) => void;
}

export class LastGoodImage {
  private lastGood?: Buffer;
  private readonly produce: LastGoodImageOptions['produce'];
  private readonly placeholder: Buffer;
  private readonly log?: LastGoodImageOptions['log'];

  constructor(options: LastGoodImageOptions) {
    this.produce = options.produce;
    this.placeholder = options.placeholder ?? PLACEHOLDER_JPEG;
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
        return fresh;
      }
      this.log?.('image producer returned no usable JPEG; serving the last good image');
    } catch (err) {
      this.log?.('image producer failed; serving the last good image', err);
    }
    return this.lastGood ?? this.placeholder;
  }

  /** Whether a real picture has been served and cached — the tile is not on the placeholder. */
  get hasLastGood(): boolean {
    return this.lastGood !== undefined;
  }
}
