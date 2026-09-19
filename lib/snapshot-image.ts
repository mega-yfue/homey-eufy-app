/**
 * What the Snapshot image serves — and why it stops watching the push thumbnail.
 *
 * The Snapshot image is the last still a *Take a snapshot* press produced. Until a press has
 * happened there is nothing to serve, so the tile borrows the retained push thumbnail: it is a
 * picture of the same camera, it costs nothing to read, and it beats an empty tile on a camera
 * nobody has pressed the button on yet.
 *
 * Borrowing it on EVERY render is what made the two images move together. Homey calls an image's
 * producer whenever it draws the tile, and the retained thumbnail is exactly what the Event image
 * shows — so every detection that replaced the thumbnail also replaced what the Snapshot tile drew
 * next, and a person watching both saw one image follow the other. The Snapshot image was then not
 * "the last still taken" at all: it was a second Event image wearing another name.
 *
 * So the thumbnail is borrowed ONCE. The first render that finds a usable one keeps the tile from
 * starting blank, and from that render on this source answers only with stills the button produced.
 * Nothing is pinned to do it: after the seed the source simply refuses, and the last-good cache
 * every camera image is wrapped in (lib/last-good-image.ts) keeps serving the picture it already
 * has — the seeded thumbnail, or the last real snapshot — with no second copy of a JPEG held here.
 */

import { isBoundedJpeg } from './last-good-image.js';

export interface SnapshotImageSourceOptions {
  /** The last still a *Take a snapshot* press produced, if there has been one. */
  taken: () => Buffer | undefined;
  /**
   * Read the retained push thumbnail — the Event image's picture. Omitted for a camera the SDK
   * retains none for, which is then a camera with nothing to show until the button is pressed.
   */
  stored?: () => Promise<unknown>;
  /** The error a render fails with when there is nothing this image may serve. */
  unavailable: () => Error;
}

export class SnapshotImageSource {
  private readonly opts: SnapshotImageSourceOptions;

  /** Whether the tile has already been seeded with a push thumbnail. */
  private borrowed = false;

  constructor(options: SnapshotImageSourceOptions) {
    this.opts = options;
  }

  /**
   * The picture to serve now.
   *
   * A still that was taken, always — it is what this image means. Otherwise the push thumbnail, but
   * only until one has been usable once; past that a render is refused, which the last-good cache
   * absorbs by serving the picture the tile is already showing.
   *
   * Whatever the store answered is passed through as it came, sniffed but not replaced: the cache
   * applies the same check on the way in, so a payload that is not a bounded JPEG is refused in one
   * place rather than two. It is also not counted as the seed — nothing was borrowed if nothing
   * usable arrived — so the next render looks again, which costs one buffer read.
   */
  async read(): Promise<unknown> {
    const taken = this.opts.taken();
    if (taken) return taken;
    if (this.borrowed || !this.opts.stored) throw this.opts.unavailable();
    const stored = await this.opts.stored();
    if (isBoundedJpeg(stored)) this.borrowed = true;
    return stored;
  }

  /** Whether the tile is showing a borrowed push thumbnail rather than a still that was taken. */
  get seeded(): boolean {
    return this.borrowed;
  }
}
