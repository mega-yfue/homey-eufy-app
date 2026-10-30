/**
 * Reading a robot's data-point reports off its `cmd/…/res` topic for a log line.
 *
 * The SDK decodes the data points it knows and passes over the rest without a word. The request that
 * makes a docked robot send its map is not known, and a robot reports back a data point the vendor app
 * writes, so the trigger shows up here as a data point reported just before the map frames arrive —
 * provided every data point is stated, not only the known ones. This module states them.
 *
 * Pure: no I/O, no clock.
 */

/**
 * Data points whose value names the robot's network: `DeviceInfo` (DP 169) carries the WiFi name, the
 * robot's IP and its MAC. Stated by length only.
 */
const NETWORK_DPS: ReadonlySet<string> = new Set(['169']);

/** The longest value stated in full. A short protobuf request or a scalar fits well inside it. */
const MAX_DP_TEXT = 300;

/** Envelope keys beside the data points, which are not data points themselves. */
const isDpKey = (key: string): boolean => /^\d+$/.test(key);

/**
 * The data points one `cmd/…/res` message reports, as `{ id → value }` in text, or `undefined` for a
 * message that carries none. Reads `payload.data` when it is an object and `payload` itself otherwise,
 * with `payload` either an object or a JSON string — the shapes a robot's report arrives in.
 */
export function reportedDps(raw: unknown): Map<string, string> | undefined {
  const outer = (raw as { payload?: unknown } | null | undefined)?.payload;
  let payload: unknown = outer;
  if (typeof outer === 'string') {
    try {
      payload = JSON.parse(outer);
    } catch {
      return undefined;
    }
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return undefined;
  const data = (payload as Record<string, unknown>).data;
  const points = data && typeof data === 'object' && !Array.isArray(data) ? data : payload;
  const out = new Map<string, string>();
  for (const [key, value] of Object.entries(points as Record<string, unknown>)) {
    if (!isDpKey(key) || value === null || value === undefined) continue;
    out.set(key, typeof value === 'object' ? JSON.stringify(value) : String(value));
  }
  return out.size ? out : undefined;
}

/**
 * A log line for the data points that changed since `last`, which it updates, or `undefined` when none
 * did. A value is stated in full up to {@link MAX_DP_TEXT} characters and by length past that; a
 * network data point ({@link NETWORK_DPS}) is stated by length alone.
 */
export function describeDpChanges(reported: ReadonlyMap<string, string>, last: Map<string, string>): string | undefined {
  const changed: string[] = [];
  for (const [id, value] of reported) {
    if (last.get(id) === value) continue;
    last.set(id, value);
    changed.push(
      NETWORK_DPS.has(id) || value.length > MAX_DP_TEXT ? `${id}=<${value.length} chars>` : `${id}=${JSON.stringify(value)}`,
    );
  }
  return changed.length ? `[dp] reported ${changed.join(', ')}` : undefined;
}
