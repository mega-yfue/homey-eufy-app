/**
 * Resident memory, where the platform will tell us.
 *
 * `process.memoryUsage()` is not universally available: on Homey Pro it throws
 * `ENOENT: uv_resident_set_memory`, because libuv reads RSS out of the process's own `/proc` entry
 * and the app container does not expose one. An unguarded call there is not a missing number, it is
 * an exception on whatever path happened to ask — which took a media session down mid-open and then
 * killed the app from a timer.
 *
 * So this answers `undefined` rather than throwing, and asks the platform only once: a host that
 * cannot report memory will not start being able to, and retrying every thirty seconds only costs a
 * throw each time.
 */

/** `undefined` until asked, then whether the platform answers at all. */
let available: boolean | undefined;

/** Resident set size in MB, or `undefined` where the platform does not report it. */
export function rssMb(): number | undefined {
  if (available === false) return undefined;
  try {
    const mb = Math.round(process.memoryUsage().rss / 1024 / 1024);
    available = true;
    return mb;
  } catch {
    available = false;
    return undefined;
  }
}

/** `" — memory 74 MB"`, or an empty string where there is nothing to report. Safe to append. */
export function memorySuffix(): string {
  const mb = rssMb();
  return mb === undefined ? '' : ` — memory ${mb} MB`;
}

/** Whether the platform has told us it cannot report memory. Only meaningful after a call. */
export function memoryUnavailable(): boolean {
  return available === false;
}

/** Reset the cached answer. Tests only. */
export function resetMemoryProbe(): void {
  available = undefined;
}
