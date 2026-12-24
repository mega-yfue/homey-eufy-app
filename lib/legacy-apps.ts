/**
 * Whether the eufy apps this one replaces are still installed on this Homey.
 *
 * Two apps came before this one — `com.eufylife.security` (cameras, doorbells, locks, sensors) and
 * `com.eufylife.home` (robot vacuums) — and a person pairing here has almost certainly arrived from
 * one of them. Knowing that is what lets pairing open with a greeting that explains the move instead
 * of a country dropdown that assumes they have never seen eufy on a Homey before. Nothing else reads
 * this, and nothing depends on the answer being right: an undetected app costs a greeting, never a
 * device.
 *
 * **How it asks, and why it is a plain HTTP request.** Each old app now serves one route,
 * `GET /api/app/<id>/installed`, declared `"public": true` in its manifest — Homey serves a public
 * route with no authorization token. So this reads it with `fetch` and nothing else. The alternative,
 * `homey.api.getApiApp(id)`, is app-to-app communication and needs the `homey:manager:api`
 * permission, which every user would have to grant on install for a cosmetic greeting. A permission
 * prompt is a real cost to every user; a greeting is worth none of it.
 *
 * **Reaching this Homey from inside this Homey.** There is no documented "my own base URL" for an
 * app, so both plausible addresses are tried in order and the first that answers wins:
 * loopback — the app and Homey's web server share it, which is how `lib/live-egress.ts` serves
 * Homey's own player — and then Homey's LAN address from `homey.cloud.getLocalAddress()`. A 404 is
 * as good an answer as a 200 for picking the address: it proves something served the request, and it
 * proves the app behind it is not installed.
 *
 * **Not on Homey Cloud.** Homey Cloud has no app Web API and no app-to-app communication at all, and
 * both old apps declare `"platforms": ["local"]`, so neither can be installed on a Cloud Homey in the
 * first place. There is nothing to find there and the probe is skipped — the one documented platform
 * difference this module has, kept behind `isCloud()` in `lib/platform.ts` rather than a check of its
 * own.
 */

import { withTimeout } from './with-timeout.js';

import { isCloud, type PlatformHost } from './platform.js';

/** An app this one replaces, and the name to show a user who recognises it from their Homey. */
export interface LegacyApp {
  readonly id: string;
  readonly name: string;
}

/**
 * The apps this one replaces.
 *
 * Hard-coded because it is a fact about history, not about the running system: these two ids are the
 * only apps that were ever the eufy app on Homey, and no new one will join them.
 */
export const LEGACY_APPS: readonly LegacyApp[] = [
  { id: 'com.eufylife.security', name: 'Eufy Security' },
  { id: 'com.eufylife.home', name: 'Eufy Clean' },
];

/** What one old app answered. `devices` is absent when the app did not report a count. */
export interface LegacyAppStatus {
  readonly id: string;
  readonly name: string;
  readonly version?: string;
  readonly devices?: number;
}

/** Base URLs to try, most likely first. `getLocalAddress()` already carries its own port. */
const LOOPBACK_BASE = 'http://127.0.0.1';

/**
 * How long one request may take.
 *
 * Short on purpose: this runs while a pair view is opening, and every miss is paid twice (two apps)
 * per address. A Homey answering its own loopback takes milliseconds, so anything near this ceiling
 * is an address that is not going to work.
 */
const REQUEST_TIMEOUT_MS = 1500;

/**
 * How long to wait for this Homey to say where it answers.
 *
 * Loopback is tried regardless, so this address only ever ADDS a second place to look — which makes a
 * slow answer worth abandoning rather than waiting on. Same order as the probe's own timeout: a call
 * that has not come back by then is not going to change the outcome.
 */
const LOCAL_ADDRESS_TIMEOUT_MS = 1500;

/**
 * The plain timers, for the one bound wait in this module.
 *
 * This module is reachable before any Homey instance is in hand (it takes an optional host), so it
 * cannot use Homey's own clock the way a device does. Node's timers are fine for a 1.5-second bound
 * that always clears itself.
 */
const NODE_CLOCK = {
  setTimeout: (fn: () => void, ms: number): unknown => setTimeout(fn, ms),
  clearTimeout: (handle: unknown): void => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * How long a detection result is trusted.
 *
 * The answer changes only when a user installs or removes an app, so this is about not re-probing
 * once per pair view rather than about freshness. Long enough that adding five devices in a row
 * probes once; short enough that removing the old app is reflected the same session.
 */
const CACHE_TTL_MS = 300_000;

/** The subset of `this.homey` this needs: the platform, and the LAN address. */
export interface LegacyHost extends PlatformHost {
  cloud?: { getLocalAddress(): Promise<string> };
}

/**
 * Read one app's answer out of whatever the Web API wrapped it in.
 *
 * Homey has returned app API results both bare and under `result` depending on firmware, and this
 * module cannot pin which — so both are unwrapped. Anything else yields `null`, which reads as "not
 * installed": a greeting is not worth guessing over a shape nobody recognises.
 *
 * `installed` is not required to be present. Reaching the handler at all is the proof — Homey only
 * routes to an app it has started — so a payload that merely names the app is enough, and one that
 * explicitly says `installed: false` is honoured.
 */
export function parseLegacyStatus(app: LegacyApp, payload: unknown): LegacyAppStatus | null {
  const unwrapped =
    payload && typeof payload === 'object' && 'result' in (payload as Record<string, unknown>)
      ? (payload as { result: unknown }).result
      : payload;
  // An array is `typeof "object"` and truthy, and would otherwise be read as an install carrying no
  // fields — so whatever answered on that path would be reported as the old app.
  if (!unwrapped || typeof unwrapped !== 'object' || Array.isArray(unwrapped)) return null;

  const record = unwrapped as Record<string, unknown>;
  if (record.installed === false) return null;

  const devices = typeof record.devices === 'number' && Number.isFinite(record.devices) ? record.devices : undefined;
  return {
    id: app.id,
    // The old app's own name is preferred — it is what the user sees in their app list — but the
    // table's name is a real answer too, so a payload without one is not a failure.
    name: typeof record.name === 'string' && record.name.trim() ? record.name.trim() : app.name,
    ...(typeof record.version === 'string' && record.version.trim() ? { version: record.version.trim() } : {}),
    ...(devices === undefined ? {} : { devices: Math.max(0, Math.trunc(devices)) }),
  };
}

/** One probe's outcome: whether anything answered at all, and what it said if it was this app. */
interface ProbeResult {
  /** True when an HTTP response came back, whatever its status. The address works. */
  served: boolean;
  status: LegacyAppStatus | null;
}

async function probe(base: string, app: LegacyApp, fetchImpl: typeof fetch): Promise<ProbeResult> {
  try {
    const res = await fetchImpl(`${base}/api/app/${app.id}/installed`, {
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    // A 404 means Homey answered and has no such app — the address is good, the app is not there.
    if (!res.ok) return { served: true, status: null };
    return { served: true, status: parseLegacyStatus(app, await res.json()) };
  } catch {
    // Connection refused, DNS, timeout, or a body that is not JSON. Nothing was learned.
    return { served: false, status: null };
  }
}

/**
 * This Homey's own web server on the LAN, as a base URL, or `undefined` when Homey does not say.
 *
 * The only documented way an app can learn where its Homey answers. It is allowed to fail — it needs
 * no permission, but it is a network call like any other.
 */
export async function localBaseUrl(homey: LegacyHost | undefined): Promise<string | undefined> {
  try {
    // BOUNDED, and this is the bug it fixes rather than a precaution. `getLocalAddress()` carries no
    // timeout of its own, and this await sat on the path a pair session navigates through: the greeting
    // asks whether an older app is installed, that probe asks for this address, and a call that never
    // settles left the whole question unanswered. The probe's own answer is cached as an in-flight
    // promise, so every later caller joined the same hung one — for the life of the process.
    //
    // What that looked like was nothing at all. The pair view's own handlers still worked (a different
    // handler each), so the country list filled and a country could be chosen; but `showView` had not
    // returned from the greeting, so the next navigation queued behind it and Continue did nothing, with
    // no error anywhere. An optional greeting must not be able to do that.
    const address = await withTimeout(
      Promise.resolve(homey?.cloud?.getLocalAddress()),
      LOCAL_ADDRESS_TIMEOUT_MS,
      () => new Error('getLocalAddress did not answer'),
      NODE_CLOCK,
    );
    if (typeof address === 'string' && address.trim()) {
      return /^https?:\/\//i.test(address) ? address.trim() : `http://${address.trim()}`;
    }
  } catch {
    // Nothing learned.
  }
  return undefined;
}

/**
 * The addresses to try for this Homey's own web server, most likely first.
 *
 * The LAN address is asked for rather than left out because loopback is not guaranteed to be the web
 * server on every firmware.
 */
async function baseUrls(homey: LegacyHost | undefined): Promise<string[]> {
  const local = await localBaseUrl(homey);
  return local && local !== LOOPBACK_BASE ? [LOOPBACK_BASE, local] : [LOOPBACK_BASE];
}

/**
 * Which of the old apps are installed on this Homey.
 *
 * Never throws and never blocks longer than the addresses it tries: pairing must open whatever the
 * answer is, and an empty list is a perfectly good answer that simply produces no greeting.
 *
 * The first address that SERVES anything is the one trusted, and the loop stops there. Trying the
 * second address after the first already answered would only re-ask a question that has been
 * answered — a 404 from a working address is "not installed", not "ask somewhere else".
 *
 * @param opts.fetchImpl injectable, for tests
 */
export async function detectLegacyApps({
  homey,
  fetchImpl = fetch,
  apps = LEGACY_APPS,
}: {
  homey?: LegacyHost;
  fetchImpl?: typeof fetch;
  apps?: readonly LegacyApp[];
} = {}): Promise<LegacyAppStatus[]> {
  if (isCloud(homey)) return [];

  for (const base of await baseUrls(homey)) {
    const found: LegacyAppStatus[] = [];
    let served = false;
    for (const app of apps) {
      const result = await probe(base, app, fetchImpl);
      served ||= result.served;
      if (result.status) found.push(result.status);
    }
    if (served) return found;
  }
  return [];
}

/**
 * The detection result, held for the app so a pair view does not pay for it.
 *
 * Refreshed on a TTL rather than watched: Homey gives an app no event for another app being
 * installed or removed, and polling for one would be a network request per interval forever to
 * decide the wording of one screen.
 *
 * `current()` is the whole point — it answers instantly from cache when the app has already probed,
 * which it has by the time anyone opens pairing, and falls back to probing only on a cold or stale
 * cache. Concurrent callers share one in-flight probe.
 */
export class LegacyApps {
  private readonly homey: LegacyHost | undefined;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private cached: LegacyAppStatus[] = [];
  private cachedAt = 0;
  private inFlight?: Promise<LegacyAppStatus[]>;

  constructor({
    homey,
    fetchImpl = fetch,
    now = Date.now,
  }: { homey?: LegacyHost; fetchImpl?: typeof fetch; now?: () => number } = {}) {
    this.homey = homey;
    this.fetchImpl = fetchImpl;
    this.now = now;
  }

  /** Whether the cache still stands. */
  private get fresh(): boolean {
    return this.cachedAt > 0 && this.now() - this.cachedAt < CACHE_TTL_MS;
  }

  /** The apps found, probing only if nothing fresh is held. */
  async current(): Promise<LegacyAppStatus[]> {
    if (this.fresh) return this.cached;
    return this.refresh();
  }

  /**
   * Probe now, and remember the answer.
   *
   * Started fire-and-forget at app init so the cache is warm long before a pair session opens; a
   * second caller arriving mid-probe joins the one in flight rather than starting another.
   */
  async refresh(): Promise<LegacyAppStatus[]> {
    this.inFlight ??= detectLegacyApps({ homey: this.homey, fetchImpl: this.fetchImpl })
      .then((found) => {
        this.cached = found;
        this.cachedAt = this.now();
        return found;
      })
      .finally(() => {
        this.inFlight = undefined;
      });
    return this.inFlight;
  }
}
