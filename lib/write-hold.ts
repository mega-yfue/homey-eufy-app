/**
 * A value written from Homey, held against reports that have not caught up with it.
 *
 * A write resolves when the device ACCEPTS it, and Homey commits the new value to the capability at
 * that moment. The read behind the capability is another matter: a camera switched on through the
 * SDK goes on reading as off until the device next reports, and on a cloud-polled family that is the
 * next poll — up to the read-through cache's lifetime later. Every refresh in between (the app's
 * timer, an event, the refresh after an action) publishes that old value, which flips the control
 * back and runs whatever the transition drives: a camera "switched off" has its RTSP publication
 * withdrawn seconds after the person turned it on.
 *
 * So a report that disagrees with a fresh write is not published while the write is held. The hold
 * ends on the first report that AGREES with the write, when the SDK says the write was not confirmed
 * ({@link WriteHold.release}), or when its ceiling passes — after which whatever the device reports
 * is the truth again, including that the write did not take.
 *
 * Nothing here schedules anything: a hold is checked when a report arrives, and a lapsed one is
 * dropped then.
 */

/** One held write. */
interface Held {
  /** The capability value written. */
  value: unknown;
  /** When the hold lapses, on the injected clock. */
  untilMs: number;
}

export class WriteHold {
  private readonly held = new Map<string, Held>();
  private readonly now: () => number;

  /** @param now the clock, injectable so a spec need not wait out a poll interval */
  constructor(now: () => number = () => Date.now()) {
    this.now = now;
  }

  /** Hold `value` on capability `id` for `ms`, replacing any earlier hold on it. */
  hold(id: string, value: unknown, ms: number): void {
    this.held.set(id, { value, untilMs: this.now() + ms });
  }

  /**
   * Whether a report of `value` on `id` may be published.
   *
   * True when nothing is held, when the report matches the held value (which ends the hold: the
   * device has caught up), and once the hold has lapsed. False only for a report that contradicts a
   * write still inside its hold.
   */
  admits(id: string, value: unknown): boolean {
    const held = this.held.get(id);
    if (!held) return true;
    if (Object.is(held.value, value) || this.now() >= held.untilMs) {
      this.held.delete(id);
      return true;
    }
    return false;
  }

  /** End the hold on `id`, so the next report is published whatever it says. */
  release(id: string): void {
    this.held.delete(id);
  }
}
