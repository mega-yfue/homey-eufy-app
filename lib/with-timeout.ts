/**
 * Bound a promise in time.
 *
 * An SDK operation — a P2P command to a camera — can sit unresolved indefinitely when the device is
 * offline or slow, and a caller that awaits it hangs with it. {@link withTimeout} resolves with the
 * operation's result, or rejects with a caller-supplied error once `ms` has passed, whichever comes
 * first.
 *
 * The operation is NOT cancelled — nothing here reaches the wire to stop it — so a late result is
 * simply ignored. Its handlers stay attached either way, which is the point: a late REJECTION is still
 * consumed, so it cannot surface as an unhandled rejection (fatal on Homey) after the timeout already
 * rejected the returned promise.
 *
 * The clock is injected so a test can drive it by hand rather than wait real seconds; the device
 * passes Homey's own `setTimeout`/`clearTimeout`, which Homey clears on app teardown.
 */
export interface TimeoutClock {
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
}

export function withTimeout<T>(
  op: Promise<T>,
  ms: number,
  makeError: () => Error,
  clock: TimeoutClock,
  onTimeout?: () => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const handle = clock.setTimeout(() => {
      if (settled) return;
      settled = true;
      onTimeout?.();
      reject(makeError());
    }, ms);
    op.then(
      (value) => {
        clock.clearTimeout(handle);
        if (settled) return;
        settled = true;
        resolve(value);
      },
      (err: unknown) => {
        clock.clearTimeout(handle);
        if (settled) return;
        settled = true;
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}
