import { test, afterEach } from "vitest";
import assert from "node:assert/strict";
import { probeGo2rtc } from "../lib/go2rtc.js";

/** Collects what the probe logged, which is the probe's actual output. */
function recorder() {
  const lines: string[] = [];
  return {
    lines,
    log: (...args: unknown[]) => lines.push(args.map(String).join(" ")),
  };
}

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** Stand in for the API without opening a socket — the probe must never reach a real one in a test. */
function serve(
  routes: Record<
    string,
    { status?: number; type?: string; body: string | Buffer }
  >,
) {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    const route = Object.entries(routes).find(([path]) =>
      url.includes(path),
    )?.[1];
    if (!route) throw new Error(`unrouted ${url}`);
    const body = route.body;
    return {
      status: route.status ?? 200,
      headers: { get: () => route.type ?? "application/json" },
      text: async () => body.toString(),
      arrayBuffer: async () =>
        Buffer.isBuffer(body) ? body : Buffer.from(body),
    };
  }) as typeof fetch;
}

test("an unreachable API is reported as the answer it is, not as a thrown probe", async () => {
  const host = recorder();
  globalThis.fetch = (async () => {
    throw Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:1984"), {
      name: "TypeError",
    });
  }) as typeof fetch;

  const results = await probeGo2rtc(host);

  assert.equal(
    results.length,
    1,
    "no frame is requested when the listing never answered",
  );
  assert.match(results[0]!.error!, /ECONNREFUSED/);
  assert.ok(
    host.lines.some((l) => l.includes("not reachable from inside the app")),
  );
});

test("a reachable API with no streams says so rather than guessing a src", async () => {
  const host = recorder();
  serve({ "/api/streams": { body: "{}" } });

  const results = await probeGo2rtc(host);

  assert.equal(
    results.length,
    1,
    "a frame from a guessed name would 404 whether or not it works",
  );
  assert.ok(host.lines.some((l) => l.includes("named no streams")));
});

test("a named stream is followed to a frame, and a JPEG is identified by its marker", async () => {
  const host = recorder();
  serve({
    "/api/streams": {
      body: JSON.stringify({ "camera-1": {}, "camera-2": {} }),
    },
    "/api/frame.jpeg": {
      type: "image/jpeg",
      body: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]),
    },
  });

  const results = await probeGo2rtc(host);

  assert.equal(results.length, 2);
  assert.equal(results[1]!.bytes, 6);
  assert.match(results[1]!.sample!, /JPEG/);
  assert.ok(host.lines.some((l) => l.includes("camera-1, camera-2")));
});

test("credentials in a producer url never reach the log", async () => {
  const host = recorder();
  const body = JSON.stringify({
    "video-1": {
      producers: [{ url: "rtsp://someuser:somepass@10.0.0.9/live0" }],
      consumers: [],
    },
    "video-2": { producers: [{ url: "rtsp://other:secret@10.0.0.8/live0" }] },
  });
  serve({
    "/api/streams": { body },
    "/api/frame.jpeg": {
      status: 500,
      type: "text/plain",
      body: 'exec: "ffmpeg"',
    },
  });

  const results = await probeGo2rtc(host);
  const printed = [results[0]!.sample!, ...host.lines].join("\n");

  assert.doesNotMatch(
    printed,
    /somepass|secret|someuser|other:/,
    "every credential, not just the first",
  );
  assert.match(
    results[0]!.sample!,
    /rtsp:\/\/\*\*\*@10\.0\.0\.9/,
    "the host is kept — it is what identifies the stream",
  );
});

test("a body that is not the shape this internal is assumed to have does not throw", async () => {
  const host = recorder();
  serve({ "/api/streams": { body: "<html>go2rtc moved on</html>" } });

  const results = await probeGo2rtc(host);

  assert.equal(results.length, 1);
  assert.equal(
    results[0]!.status,
    200,
    "reachable — the body just was not parseable as a stream map",
  );
});
