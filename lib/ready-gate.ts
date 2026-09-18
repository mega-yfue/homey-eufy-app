import type { TimeoutClock } from './with-timeout.js';

/**
 * A latch callers hold at until something they need exists, and that can be shut again when it stops
 * existing.
 *
 * Written for the one thing a Homey app cannot await where it would read best: its own sign-in.
 * `onInit` has to return promptly and a login can wait on a 2FA code forever, so the login is fired
 * and forgotten — and Homey goes on to initialise every device while it is still in flight. A device
 * that simply READ the client at that moment found nothing and gave up, which left the whole
 * bring-up to the app calling `connect()` again once the login landed. Everything a user could see
 * therefore happened on the second pass, and the first had done nothing at all.
 *
 * So a caller waits here instead of giving up. Opened with the value everyone was waiting for, and
 * shut again when it stops being true — a re-login replaces the client — which is why this is a gate
 * rather than a promise handed out once.
 *
 * A wait is BOUNDED, and expiry answers `undefined` rather than throwing: the thing may genuinely
 * never arrive (a challenge nobody answers), and a caller that waited forever would be a device that
 * never gets round to reporting itself unavailable. Giving up is an answer, not a failure.
 */
export class ReadyGate<T> {
  private open = false;
  private value?: T;
  /** Everyone currently held at the gate. Each is removed as it is let through, however that happens. */
  private readonly waiting = new Set<(value: T | undefined) => void>();

  /** Whether the gate stands open — for a caller deciding whether there is anything to wait for. */
  get isOpen(): boolean {
    return this.open;
  }

  /** Open it: everyone held here, and everyone who arrives before the next {@link shut}, gets `value`. */
  release(value: T): void {
    this.open = true;
    this.value = value;
    // Drained before the callbacks run, so a waiter that re-enters the gate from its own resolution
    // is queued for the NEXT release rather than dropped from the set mid-iteration.
    const held = [...this.waiting];
    this.waiting.clear();
    for (const letThrough of held) letThrough(value);
  }

  /**
   * Shut it again, so the next arrival waits for the next {@link release}.
   *
   * Nothing already let through is affected — it holds a value that WAS true when it asked, and this
   * says nothing about what that caller went on to do with it.
   */
  shut(): void {
    this.open = false;
    this.value = undefined;
  }

  /**
   * Wait for the gate, giving up after `ms`.
   *
   * @returns the released value, or `undefined` if the gate did not open in time.
   */
  wait(ms: number, clock: TimeoutClock): Promise<T | undefined> {
    if (this.open) return Promise.resolve(this.value);
    return new Promise<T | undefined>((resolve) => {
      let handle: unknown;
      const letThrough = (value: T | undefined): void => {
        clock.clearTimeout(handle);
        this.waiting.delete(letThrough);
        resolve(value);
      };
      handle = clock.setTimeout(() => letThrough(undefined), ms);
      this.waiting.add(letThrough);
    });
  }
}
