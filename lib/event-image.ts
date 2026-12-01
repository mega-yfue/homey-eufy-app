/**
 * Waiting for the picture a detection is about to bring.
 *
 * The Event image serves `camera().snapshotStored()` — the latest push thumbnail the SDK retains —
 * and the app refreshes it the moment a detection fires. That refresh is ALWAYS TOO EARLY, and the
 * SDK's own push handler is why: it takes the thumbnail's URL off the push, hands the URL to a
 * downloader without awaiting it, and decodes the same push into the semantic event in the same tick
 * (`observeStoredImage` then `decodeCapabilityEvent`, in the SDK's `client/eufy-mega.ts`). A retained
 * image is replaced only once a newer one has been fetched and validated, so until that download
 * finishes `snapshotStored()` keeps answering the PREVIOUS picture. A Flow started by "A person was
 * detected" that attaches the Event image therefore attaches the last person, not this one.
 *
 * There is nothing to subscribe to. The SDK's retained-thumbnail store is passive by contract — it
 * returns bytes or it rejects — and it exposes neither the arrival nor the sequence number behind it.
 * What the app CAN do is look at those bytes and notice when they change, which is what this does: a
 * fingerprint taken as the detection fires, and the same fingerprint taken again until it differs.
 * Reading a retained buffer does no network, P2P or transcoding work, so a look costs one hash.
 *
 * The camera runs this on every detection, so the tile catches up on its own. The Flow condition card
 * is the same wait, exposed — so a Flow can hold until the new picture is there before sending it.
 */

import { createHash } from 'node:crypto';
import { isBoundedJpeg } from './last-good-image.js';

/**
 * How often the retained thumbnail is looked at while waiting.
 *
 * A look is a hash of a buffer the SDK already holds, so the interval is chosen for how promptly a
 * Flow should continue rather than for what it costs: twice a second is under the granularity anyone
 * notices in a notification, and a thumbnail that lands between two looks waits at most this long.
 */
export const POLL_MS = 500;

/**
 * The bounds on how long anything waits for a thumbnail.
 *
 * The ceiling is about the Flow, not about eufy. A condition card HOLDS the Flow that runs it, so the
 * wait has to end at a number a person would accept between "a person was detected" and the
 * notification reaching their phone — and twenty seconds is already far longer than the download
 * takes. Past it the honest answer is that no picture is coming, which is what the card then says.
 * Whether Homey itself abandons a card that runs longer has not been measured here; a ceiling this
 * low keeps the question academic.
 */
export const MIN_WAIT_SECONDS = 1;
export const MAX_WAIT_SECONDS = 20;

/** What the card waits when its argument is missing or unreadable. */
export const DEFAULT_WAIT_SECONDS = 10;

/**
 * Read a Flow argument into a usable number of seconds.
 *
 * Clamped rather than rejected, as the detection clear-time setting is: a value out of range should
 * behave sensibly, not fail the card.
 */
export function waitSecondsFrom(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_WAIT_SECONDS;
  return Math.min(MAX_WAIT_SECONDS, Math.max(MIN_WAIT_SECONDS, Math.round(n)));
}

export interface EventImageWatchOptions {
  /** Read the retained push thumbnail. Rejects when the SDK has none — see `snapshotStored()`. */
  read: () => Promise<unknown>;
  /** Sleep between looks. Injected so a spec runs without real time, and so Homey owns the timer. */
  sleep?: (ms: number) => Promise<void>;
  /** The clock, injected for the same reason. */
  now?: () => number;
  /** How long between looks. See {@link POLL_MS}. */
  pollMs?: number;
}

/**
 * Whether the Event image has caught up with the detection that fired.
 *
 * One per camera, living as long as the device does. It holds a fingerprint and a flag — never a
 * picture: keeping the previous thumbnail to compare against would pin a JPEG per camera past the
 * SDK's own retention, and external Buffers are the memory this host has least of.
 */
export class EventImageWatch {
  private readonly opts: Required<EventImageWatchOptions>;

  /** The picture the last detection found already retained — the one it is expected to replace. */
  private before?: string;

  /** Whether a detection is still waiting for its picture. */
  private outstanding = false;

  /** The picture Homey was last told to re-read — see {@link unshown}. */
  private shown?: string;

  constructor(options: EventImageWatchOptions) {
    this.opts = {
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      now: Date.now,
      pollMs: POLL_MS,
      ...options,
    };
  }

  /**
   * A detection fired: the picture retained now is the one it is about to replace.
   *
   * Called BEFORE the Flow trigger, and the order is the whole mechanism — sample after the card has
   * fired and the Flow can already be asking the question against a baseline that was never taken.
   */
  async begin(): Promise<void> {
    this.before = await this.look();
    this.outstanding = true;
  }

  /**
   * Whether the Event image has caught up with the last detection, waiting up to `timeoutMs` for it.
   *
   * True at once when nothing is outstanding — no detection yet, or one whose picture has already
   * been seen — because the retained thumbnail is then as current as it will get, and a Flow asking
   * the question should not be held up to be told so. False when the window passes with the same
   * picture retained: a detection that brings no thumbnail is a real answer, not a hang, and it is
   * the answer the card exists to give.
   *
   * Concurrent callers share one look per {@link POLL_MS}: a doorbell visit is several detection
   * events and a Flow card or two, each waiting here, and uncoordinated they hashed the same picture
   * once per waiter per poll. A waiter that arrives between looks waits for the next one.
   */
  async caughtUp(timeoutMs: number): Promise<boolean> {
    const deadline = this.opts.now() + timeoutMs;
    for (;;) {
      if (!this.outstanding) return true;
      const due = this.lookedAt + this.opts.pollMs - this.opts.now();
      if (due <= 0) {
        this.lookedAt = this.opts.now();
        const seen = await this.look();
        if (seen !== undefined && seen !== this.before) {
          this.before = seen;
          this.outstanding = false;
          return true;
        }
      }
      const left = deadline - this.opts.now();
      if (left <= 0) return false;
      await this.opts.sleep(Math.min(due > 0 ? due : this.opts.pollMs, left));
    }
  }

  /** When {@link caughtUp} last looked, for whichever waiter — what makes the poll shared. */
  private lookedAt = Number.NEGATIVE_INFINITY;

  /**
   * Whether the picture retained now is one Homey has not yet been told to re-read, marking it told.
   *
   * One detection asks for a refresh several times over: once per detection event a push decodes into
   * (a person is also motion), once more when its picture lands, and once from every Flow condition
   * card waiting on it. Each refresh makes Homey re-read the image for everything showing it, so all
   * but the first for one picture copy the same bytes again for nothing. The mark is taken in the same
   * tick as the look, so of several callers racing on one picture exactly one is answered true. False
   * when nothing usable is retained.
   */
  async unshown(): Promise<boolean> {
    const seen = await this.look();
    if (seen === undefined || seen === this.shown) return false;
    this.shown = seen;
    return true;
  }

  /** Whether a detection is still waiting for its picture. */
  get waiting(): boolean {
    return this.outstanding;
  }

  /**
   * What is retained now, as twenty bytes rather than the picture.
   *
   * `undefined` for every way there is no usable picture — nothing retained, a download that failed,
   * bytes that are not a bounded JPEG — because all of them mean the same thing here: not the new
   * one yet. The sniff is the app's own, so a payload the Event image would refuse to serve is not
   * mistaken for the detection's picture either.
   */
  private async look(): Promise<string | undefined> {
    try {
      const jpeg = await this.opts.read();
      if (!isBoundedJpeg(jpeg)) return undefined;
      return createHash('sha1').update(jpeg).digest('base64');
    } catch {
      return undefined;
    }
  }
}
