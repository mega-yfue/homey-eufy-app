/**
 * Is Homey's own go2rtc reachable from inside an app, and can it hand back a still?
 *
 * **A diagnostic, not a feature.** Nothing here runs unless the `go2rtcProbe` app setting is set, and
 * everything it does is a GET. It exists to answer one question that would change this app's whole
 * media design if the answer is yes.
 *
 * The question. Homey Pro runs **go2rtc** to serve web playback — its config lives at
 * `/run/go2rtc/go2rtc.yaml`, which surfaced publicly when a firmware RC changed that file's ownership
 * and broke `createVideoOther()` stream registration. go2rtc exposes a still-frame endpoint
 * (`/api/frame.jpeg?src=<stream>`), and if an app can reach it, a snapshot costs this process **no
 * decoder at all**: no WASM module, none of the ~46 MB decoder floor, and none of the ~24 MB glibc
 * arena block that opening a P2P live pull charges permanently (`docs/investigations/malloc-arenas.md`).
 * That is a better answer than either route in `docs/investigations/in-process-decoders.md`.
 *
 * Why it is a probe and not an implementation, and this is the part to read before building on it:
 *
 * - **It is an undocumented internal.** The Apps SDK offers `createVideo*`; it does not offer go2rtc.
 *   The report that revealed the path is itself the evidence that Athom changes it without notice —
 *   a file-ownership change between two release candidates broke registration for everyone.
 * - **Reachability is the unknown.** An app runs sandboxed and may have no route to the API at all.
 *   That is exactly what this measures rather than assumes.
 * - **The stream name is a second unknown.** `frame.jpeg` needs a `src`, and whether the stream this
 *   app registers through `createVideoRTSP()` appears under a name a caller can use is not knowable
 *   from the SDK's types.
 *
 * A negative answer is worth as much as a positive one: it closes the question instead of leaving it
 * to be re-asked every time the memory arithmetic bites.
 *
 * **What it measured, on a Homey Pro, from inside an app.** `GET /api/streams` answers `200` with the
 * registered stream — so the API IS reachable, and the two unknowns above about reachability and
 * stream naming are both answered yes. `GET /api/frame.jpeg?src=…` then answers
 * `500 exec: "ffmpeg": …`: go2rtc renders a still by shelling out to ffmpeg through its `exec` module,
 * and Homey keeps `exec` out of `app.modules` deliberately — its config comment says that is exactly
 * what stops an app-supplied `exec:` source URL running commands.
 *
 * So the still is refused by the one part of the lock-down a reachable API does not get you past, and
 * this file is kept because it produced that answer and would notice if either half ever changed.
 * See `docs/investigations/go2rtc-frame.md`.
 */

/**
 * Credentials out of anything printed.
 *
 * `/api/streams` returns each stream's PRODUCER url, and for a stream this app registered that is the
 * camera's RTSP url **with its username and password in it**. Truncating to a few hundred characters
 * is not redaction: the credentials are at the front. This output gets pasted into issues and chat
 * logs, so it is redacted on the way out — `redactUrl` is the same helper the RTSP path already uses
 * for the same reason. Every `//user:pass@` in the body, not just the first: a listing can name
 * several streams.
 */
const redactAll = (text: string): string =>
  text.replace(/\/\/[^@/\s"]*@/g, "//***@");

/** Where go2rtc's API listens by default. The `api.listen` key in its yaml is what actually decides. */
const DEFAULT_API = "http://127.0.0.1:1984";
/**
 * Short by design. A sandbox with no route answers with a connection error immediately, but one
 * behind a filtering layer can hang — and this runs during `onInit`, which a Homey app must finish
 * promptly.
 */
const TIMEOUT_MS = 2_000;
/** Enough of a response to identify it; never the whole body, which for a frame is an image. */
const SAMPLE_CHARS = 300;

/** What one GET answered, in a shape that reads the same in a log whether it worked or not. */
export interface ProbeResult {
  url: string;
  status?: number;
  contentType?: string;
  bytes?: number;
  sample?: string;
  error?: string;
}

/** The host object this needs — the app's own logger, and nothing else. */
export interface ProbeHost {
  log(...args: unknown[]): void;
}

/**
 * One read-only GET, reporting what came back rather than throwing.
 *
 * A probe that throws tells you it failed; one that reports tells you HOW, and the difference between
 * `ECONNREFUSED` (nothing listening), a timeout (something in the path is dropping it) and a 403
 * (reachable but refused) is the whole result here.
 */
async function get(url: string, binary = false): Promise<ProbeResult> {
  const control = new AbortController();
  const timer = setTimeout(() => control.abort(), TIMEOUT_MS);
  try {
    const response = await fetch(url, { signal: control.signal });
    const contentType = response.headers.get("content-type") ?? undefined;
    if (binary) {
      const body = Buffer.from(await response.arrayBuffer());
      const jpeg = body.length > 3 && body[0] === 0xff && body[1] === 0xd8;
      return {
        url,
        status: response.status,
        contentType,
        bytes: body.length,
        sample: jpeg
          ? "JPEG (SOI marker present)"
          : body.subarray(0, 16).toString("hex"),
      };
    }
    const text = await response.text();
    return {
      url,
      status: response.status,
      contentType,
      bytes: text.length,
      sample: redactAll(text).slice(0, SAMPLE_CHARS),
    };
  } catch (e) {
    return {
      url,
      error: e instanceof Error ? `${e.name}: ${e.message}` : String(e),
    };
  } finally {
    clearTimeout(timer);
  }
}

/** One line per attempt, so a log tells the whole story without the reader correlating anything. */
function report(host: ProbeHost, label: string, result: ProbeResult): void {
  const parts = [
    label,
    result.error ??
      `${result.status} ${result.contentType ?? "no content-type"}`,
  ];
  if (result.bytes !== undefined) parts.push(`${result.bytes}B`);
  if (result.sample) parts.push(result.sample.replace(/\s+/g, " "));
  host.log(`[go2rtc] ${parts.join("  |  ")}`);
}

/**
 * Ask go2rtc what it has, and — if it names a stream — whether it will hand back a frame from one.
 *
 * Read-only throughout: `/api/streams` lists, `/api/frame.jpeg` reads. Neither registers, mutates or
 * removes anything, so a probe that runs on a user's Homey cannot disturb the playback they are
 * watching. Returns what it learned so a caller can assert on it; logs it either way.
 */
export async function probeGo2rtc(
  host: ProbeHost,
  api = DEFAULT_API,
): Promise<ProbeResult[]> {
  const results: ProbeResult[] = [];
  const streams = await get(`${api}/api/streams`);
  report(host, "GET /api/streams", streams);
  results.push(streams);

  // Only worth asking for a frame from a stream that was actually named. Guessing a `src` would
  // answer 404 whether or not the endpoint works, which is the one result that would mislead.
  const names = streamNames(streams.sample);
  if (!names.length) {
    host.log(
      streams.error
        ? "[go2rtc] not reachable from inside the app — that closes it; see lib/go2rtc.ts"
        : "[go2rtc] reachable, but it named no streams — open a camera in the web app and probe again",
    );
    return results;
  }

  host.log(`[go2rtc] streams: ${names.join(", ")}`);
  const frame = await get(
    `${api}/api/frame.jpeg?src=${encodeURIComponent(names[0]!)}`,
    true,
  );
  report(host, `GET /api/frame.jpeg?src=${names[0]}`, frame);
  results.push(frame);
  return results;
}

/**
 * The stream names in a `/api/streams` body, best-effort.
 *
 * go2rtc answers an object keyed by stream name. Parsed defensively rather than typed: this is an
 * undocumented internal whose shape is not promised to anyone, and a probe that throws on an
 * unexpected body would report "unreachable" for a service that answered perfectly well.
 */
function streamNames(body: string | undefined): string[] {
  if (!body) return [];
  try {
    const parsed: unknown = JSON.parse(body);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? Object.keys(parsed)
      : [];
  } catch {
    return [];
  }
}
