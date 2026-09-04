/**
 * "Ask once." An operation the device has said it does not support is not asked again.
 *
 * The SDK throws `CapabilityNotSupportedError` when a unit cannot do something — a fact about the
 * device, not the moment, so retrying only produces the same throw (and, on a Flow that fires often, a
 * stream of them). {@link runGuarded} records the refusal against `blocked` and fails every later
 * attempt fast, with the caller's own "unavailable" error, without touching the device.
 *
 * Pure and injected so it can be tested without a Homey or the SDK: the device passes the real
 * `CapabilityNotSupportedError` check and its localized error.
 */
export interface GuardOptions<T> {
  /** The operation's stable key (`camera.enabled`, `set:motion.motionDetection`). */
  key: string;
  /** The set of keys already refused. Mutated when a new refusal is seen. */
  blocked: Set<string>;
  /** The operation to run. */
  run: () => Promise<T>;
  /** Whether an error is the SDK's "not supported on this device" signal. */
  isUnsupported: (err: unknown) => boolean;
  /** The error to throw when the op is (or becomes) blocked — the caller's localized "unavailable". */
  unsupportedError: () => Error;
  /** Optional log for the two moments worth seeing: a skip, and a first refusal. */
  log?: (message: string, err?: unknown) => void;
}

export async function runGuarded<T>(opts: GuardOptions<T>): Promise<T> {
  const { key, blocked, run, isUnsupported, unsupportedError, log } = opts;
  if (blocked.has(key)) {
    log?.(`skipping ${key}: the device already answered it is not supported`);
    throw unsupportedError();
  }
  try {
    return await run();
  } catch (err) {
    if (isUnsupported(err)) {
      blocked.add(key);
      log?.(`${key} is not supported on this device; will not ask again`, err);
      throw unsupportedError();
    }
    throw err;
  }
}
