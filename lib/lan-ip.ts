/**
 * The station's LAN address, from its cloud device record.
 *
 * The RTSP URL is assembled, not device-reported (see lib/rtsp.ts), so the app needs the address the
 * station serves on. The SDK does not expose that directly, but the cloud record it hands back on
 * `getDevices()` carries the device's self-reported IP — the same field the SDK reads to prefer a
 * direct on-LAN P2P lookup. These are a small port of that resolution, kept here so the app depends
 * on nothing beyond the public record.
 */

/** True for an RFC-1918 private IPv4 (a routable LAN address, not a WAN/public one). */
export function isPrivateIpv4(s: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m) return false;
  if (m.slice(1).some((o) => Number(o) > 255)) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/**
 * The freshest LAN IP in a station's cloud record, or `undefined`.
 *
 * The record carries the IP in several places of differing trust: the `params` array is self-reported
 * on every heartbeat and timestamped, so it tracks a device that roamed; `ip_addr` is frozen at
 * pairing and goes stale; `local_ip` is often empty or the WAN address. So this takes the newest
 * private-IPv4 param value, and only falls back to `local_ip` / `ip_addr` when no param carries one.
 */
export function freshestLanIp(raw: unknown): string | undefined {
  const rec = raw as
    | { params?: Array<{ param_value?: unknown; update_time?: unknown }>; ip_addr?: unknown; local_ip?: unknown }
    | undefined;
  let best: { ip: string; ts: number } | undefined;
  for (const p of rec?.params ?? []) {
    const v = typeof p?.param_value === 'string' ? p.param_value : undefined;
    if (!v || !isPrivateIpv4(v)) continue;
    const ts = typeof p.update_time === 'number' ? p.update_time : 0;
    if (!best || ts > best.ts) best = { ip: v, ts };
  }
  if (best) return best.ip;
  for (const cand of [rec?.local_ip, rec?.ip_addr]) {
    if (typeof cand === 'string' && isPrivateIpv4(cand)) return cand;
  }
  return undefined;
}
