/**
 * The short scalar values in a device's cloud record, as one line for a log.
 *
 * A state this app shows is the SDK's reading of what the device reported, and when the two disagree
 * with the device itself — a camera shown as off that is on — the question is what was reported, which
 * no log line carries. This is that: every reported parameter whose value is a bare number or boolean,
 * as `id=value`, in id order.
 *
 * Only bare numbers and booleans. A record also holds names, addresses, URLs with their credentials
 * and key material, and all of those are longer or structured; a value that is anything but a short
 * number or `true`/`false` is left out rather than judged.
 */
export function reportedScalars(raw: unknown): string {
  const rec = raw as
    | { params?: Array<{ param_type?: unknown; param_value?: unknown }> | Record<string, unknown> }
    | undefined;
  const entries: Array<[unknown, unknown]> = Array.isArray(rec?.params)
    ? rec.params.map((p) => [p?.param_type, p?.param_value])
    : Object.entries(rec?.params ?? {});
  return entries
    .filter(
      (entry): entry is [string | number, string | number | boolean] =>
        /^\d+$/.test(String(entry[0])) && SCALAR.test(String(entry[1])) && typeof entry[1] !== 'object',
    )
    .sort((a, b) => Number(a[0]) - Number(b[0]))
    .map(([id, value]) => `${id}=${String(value)}`)
    .join(' ');
}

/** A bare integer of at most six digits, or a boolean: long enough for a state, too short for an id. */
const SCALAR = /^(-?\d{1,6}|true|false)$/i;
