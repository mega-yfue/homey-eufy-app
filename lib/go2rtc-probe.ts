/**
 * TEMPORARY DIAGNOSTIC: whether this app can see Homey's go2rtc API, and what it reports.
 *
 * go2rtc is what pulls a registered RTSP URL from the station and relays it to viewers, so it is the
 * one process that knows whether anybody is watching — the station serves several sessions at once and
 * its `DESCRIBE` answer does not change with them. `/api/streams` lists each stream's producers and
 * consumers. This only logs what each candidate address answers; nothing acts on it yet.
 */

/** go2rtc's default API port. */
const GO2RTC_API_PORT = 1984;

/** Loopback, then the default Docker bridge gateway an app container may reach its host on. */
const FIXED_HOSTS = ['127.0.0.1', '172.17.0.1'];

const REQUEST_TIMEOUT_MS = 2000;
const LOCAL_ADDRESS_TIMEOUT_MS = 2000;
const MAX_BODY_CHARS = 1500;

export interface Go2rtcProbeHost {
  cloud?: { getLocalAddress(): Promise<string> };
}

/** Hide credentials embedded in any URL in a body before it is logged. */
function redactBody(body: string): string {
  return body.replace(/([a-z][a-z0-9+.-]*:\/\/)[^@/\s"']+@/gi, '$1***@');
}

async function lanHost(homey: Go2rtcProbeHost): Promise<string | undefined> {
  try {
    const address = await Promise.race([
      Promise.resolve(homey.cloud?.getLocalAddress()),
      new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), LOCAL_ADDRESS_TIMEOUT_MS).unref()),
    ]);
    if (typeof address !== 'string' || !address.trim()) return undefined;
    return new URL(/^https?:\/\//i.test(address) ? address.trim() : `http://${address.trim()}`).hostname;
  } catch {
    return undefined;
  }
}

/** Log what `GET /api/streams` answers on every candidate go2rtc address. Never throws. */
export async function probeGo2rtc(homey: Go2rtcProbeHost, log: (message: string) => void, label: string): Promise<void> {
  const hosts = [...FIXED_HOSTS];
  const lan = await lanHost(homey);
  if (lan && !hosts.includes(lan)) hosts.push(lan);
  await Promise.all(
    hosts.map(async (host) => {
      const url = `http://${host}:${GO2RTC_API_PORT}/api/streams`;
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
        const body = redactBody(await res.text()).slice(0, MAX_BODY_CHARS);
        log(`[go2rtc] ${label} ${url} → ${res.status}: ${body}`);
      } catch (err) {
        const cause = (err as { cause?: { code?: string } }).cause?.code;
        log(`[go2rtc] ${label} ${url} → ${cause ?? (err as Error).name ?? String(err)}`);
      }
    }),
  );
}
