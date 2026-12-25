/**
 * How long a Smart Sock reading stands for the present, in ms. The sock streams while it is worn, so
 * a longer silence means it is off, flat or out of reach.
 */
const VITAL_MAX_AGE_MS = 15 * 60_000;

/** The readings that must never be shown once they are old: a tile has no way to say how old one is. */
const VITALS: ReadonlySet<string> = new Set(['eufy_smart_sock_heartrate', 'eufy_smart_sock_bloodoxygen']);

/**
 * Whether a capability is a vital sign with no current reading behind it, and so must be blank.
 *
 * @param value what the latest sample says; a sock that could not measure leaves it out
 * @param sampledAt when the sock took that sample, in Unix seconds
 */
export function isLapsedVital(id: string, value: unknown, sampledAt: unknown, now: number): boolean {
  if (!VITALS.has(id)) return false;
  return value === undefined || typeof sampledAt !== 'number' || now - sampledAt * 1000 > VITAL_MAX_AGE_MS;
}
