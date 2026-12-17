# The 20–30 MB RSS steps are probably malloc arenas — and only Athom holds the lever

> Status: **downgraded 2026-12-14** — see [the last section](#downgraded-2026-12-14-memory-outside-v8-grows-only-7-to-14-mb-at-start-up).
> Before that: **live, but its stated MECHANISM is refuted** — the SDK's stream decrypt is synchronous and
> reaches no threadpool. See [the correction](#correction-2026-09-10-the-decrypt-is-synchronous-so-it-is-not-threadpool-work)
> at the end before acting on anything above it, including the ask standing with Athom. The pressure
> is real and reproduced; what causes it is open again. Originally recorded as:
>
> **live, and reproduced again on 2026-09-06 with no in-process video at all** — see
> [the second reproduction](#the-second-reproduction-2026-09-06) at the end. An earlier revision marked
> this dated on the grounds that the per-stream pressure went away with the abandoned HLS/WebRTC design.
> The pressure did not go away; only one of its sources did. The remaining one is the SDK's own P2P
> crypto, which runs on the same libuv threadpool, and it is enough on its own to end the app.

**Where the work lands:** Athom. The in-app experiment has been run and answered (see the verdict
below): `env.json` never reaches the process environment, so the app cannot tune glibc itself.
Community report of the same fingerprint:
[RSS grows in 20–30 MB steps between event-loop ticks](https://community.homey.app/t/rss-grows-in-20-30-mb-steps-between-event-loop-ticks-and-the-first-hours-after-start-decide-the-floor-is-this-known/158723).

## Why the fingerprint says "arenas"

Three observations, none of which V8 explains and all of which glibc's allocator does:

- **The steps land BETWEEN event-loop ticks.** Page-fault counters bracketing an iteration put the
  growth outside JS execution — so it is native threads allocating: libuv's threadpool, which is
  where Node runs async crypto. DTLS-SRTP (werift) and the SDK's stream decrypt both lean on it.
- **The steps are quantised at 20–33 MB.** glibc gives each contended thread its own arena; an
  arena's touched pages arrive in RSS as one large block, not gradually.
- **The floor is set early and never returns.** glibc does not trim arenas back to the OS. Whatever
  arena set the first busy hours establish is the resident floor for the life of the process —
  "the first hours decide the floor", verbatim.

It also fits this app's own numbers: the ~27 MB retained after a stream closed cleanly, and the
steady climb during one WebRTC stream on top of a ~120 MB baseline (measured at 125 MB idle today,
against a 150 MB warning and a forced stop around 160 — see the second reproduction below).

## The experiment, and its verdict

`MALLOC_ARENA_MAX=2` caps the arena count (the classic container fix). The question was whether an
app can set it at all: glibc reads the variable at the process's first allocation, long before any
JS runs, so it only works if the platform injects it at spawn. An `env.json` with the value was
deployed and `app.ts` logged what the process saw at init:

```
Eufy app initialised — … — MALLOC_ARENA_MAX=unset
```

That is the "never injected" branch, and it is by design: Homey's `env.json` is surfaced to app
code as `Homey.env.*` (intended for API keys), not written into the process environment. There is
no in-app fallback either — Node exposes no `mallopt`, and re-exec'ing `node` with the variable
requires `exec`, which this host refuses. The `env.json` has been removed again; the init log line
stays, so if the platform ever starts injecting a spawn environment, the log will say so.

## What Athom said — asked and answered (2026-09-06)

The case was put to them: `MALLOC_ARENA_MAX=2` (or jemalloc) in the app-host spawn environment is a
platform-wide RSS reduction for every app with native-thread activity, it costs one environment
variable, and apps demonstrably cannot set it themselves. Two answers came back, and both are load-
bearing for this app:

- **The watchdog kills on `mem.rss`.** Visible from outside with
  `homey api apps get-app-usage --id <app> --json`, and — in their words — *"vanuit je app process kan
  je daar niet echt makkelijk bij"*. That is the confirmation this repo was missing: the number that
  ends the app is RSS, and an app cannot read it from inside. It also settles what the readings in
  `lib/memory.ts` are: RSS where a host will report it, the cgroup as a stand-in where one will not,
  and neither is the watchdog's own figure. **`get-app-usage` is the ground truth to check a log line
  against.**
- **The limit will not be raised, and there is no mechanism coming.** Raising it per app is refused on
  the obvious grounds — every developer would ask. They have floated a *permission* a developer could
  request and a user would see at install, the way Homey API access works, so the choice for a heavy
  app sits with the user. It is **not on the roadmap**.

Nothing was said about `MALLOC_ARENA_MAX` itself, so that ask is open rather than declined.

### What that means here

The memory ceiling is fixed and this app has to fit under it as it stands. Every megabyte is the app's
own problem, which makes two things follow directly:

- The arena pressure is worth attacking at the source — fewer native-thread allocations — because there
  is no headroom coming to absorb it. That is what the RTSP read change below does.
- **The snapshot decode has to be judged against that ceiling.** A 1080p H.265 capture peaks around
  +57 MB (`in-process-decoders.md`), and if the steady-state RSS leaves less than that, the feature
  cannot ship as it is regardless of how correct the picture is. `get-app-usage` is how to find out,
  and it should be read on an idle app before anyone tunes the decoder further.

## The second reproduction (2026-09-06)

A Homey Pro 2026, running the app with **no in-process video and no snapshot taken** — RTSP live video
only, so not one frame entered the process. It died anyway:

```
19:00:48  Eufy app initialised — memory: heap 19 MB, video 4 MB — MALLOC_ARENA_MAX=unset
19:01:52  [app] memory high-water 37 MB (heap 33, video 4)
                                       ← five 30s samples, none of which moved
19:04:25  ⚠ The app has crashed. Memory Warning Limit Reached
```

This is the cleanest evidence yet, for three reasons:

1. **Nothing in-process could explain it.** The abandoned media path is gone, RTSP keeps the video out
   of the app, and no snapshot ran, so the H.265 decoder was never even instantiated. There is no
   Buffer story here at all.
2. **The growth was invisible to V8.** `noteMemory()` samples every 30 s and logs an 8 MB climb; it
   printed 37 MB and then nothing for two and a half minutes while the platform killed the app. So
   whatever grew was not heap and not `external_memory` — exactly the arena fingerprint, and exactly
   what the community thread describes.
3. **The tripwire fired.** `MALLOC_ARENA_MAX=unset` on the init line, as designed.

A longer capture of the same build made the shape plainer still: the app crashed at **19:04**, again at
**~19:23**, and the second one happened after sixteen minutes in which the log records almost nothing —
two `event image refreshed` lines and a high-water that never moved off 36 MB. **It dies while idle**, on
a roughly fifteen-to-twenty minute cycle, with heap flat at 32–33 MB throughout. Against a 125 MB idle
RSS and a 150 MB warning, that is 25 MB of growth from doing very little, in the accounting V8 cannot see.

That capture also caught the read storm verbatim — one doorbell, twenty `reported RTSP URL read` lines
at 800 ms intervals from 19:04:56 to 19:05:11, ending in `could not read the device RTSP URL`, and the
whole cycle again at 19:23:39 and 19:35:54. That is `READY_TIMEOUT_MS / READY_POLL_MS` P2P reads per
resolve, per camera, exactly as described below, and it is the single largest source of native-thread
work in an otherwise idle app.

### What was fixed in response, and what was not

The allocator lever is still Athom's. What this app can do is stop feeding it, and two changes came out
of this run:

- **`lib/rtsp-video.ts` no longer reads the device URL inside its readiness loop.** That read is a P2P
  command; the loop around it ran up to twenty times per resolve, per camera, on every idle cycle, and
  the log shows exactly that cadence in the minutes before the crash. The readiness wait now spins on
  the `DESCRIBE` probe (one LAN round-trip) and the P2P read happens at most three times, only for a
  camera this app has just published. A camera that reports no URL is remembered and left alone for
  five minutes instead of being re-published and re-read on every ask.
- **`lib/memory.ts` reaches for the closest thing to the watchdog's number it can get.** RSS was
  unreadable on this host — both libuv and `/proc/self/statm` failed, which is why every line above has
  no `rss` — so a `/proc/self/status` (`VmRSS`) reader was added, and beneath it the **cgroup** counters
  (`memory.current`/`memory.max`, and the v1 layout) with the limit alongside. `app.ts` takes its
  high-water from RSS first, since that is what the watchdog reads, then the cgroup as a stand-in, then
  the V8 pair — so the next occurrence leaves a trail rather than a silence. The cgroup figure is an
  upper bound on RSS, not a substitute for it: it counts page cache and kernel memory too.

Neither change is a fix for the arenas. They reduce the rate at which arenas are created and make the
growth visible; if the app still dies, the log will now say what it died at and how close to the limit
it was, which is what this run could not.

## The third reproduction (2026-09-06) — an arena block for a snapshot that decoded nothing

The sharpest one, and it was proposed as a falsifiable test rather than found by accident.

A camera reported `H264 High CABAC`. At the time the profile gate refused that **before any decoder was
constructed** — no decoder reached, not one macroblock decoded — and the app logged exactly that:

```
no snapshot for this camera: H264 High CABAC — the in-process decoders handle H.265, and H.264
Baseline without CABAC
```

That refusal is gone since — an `ffmpeg` child decodes every profile of both codecs — but nothing here
depends on it: the point is what was charged with the decoder never reached, and the arena block belongs
to the STREAM rather than to anything downstream of it.

RSS nevertheless went from **125 MB to 149 MB**: +24 MB, in the 20–33 MB band this document describes,
and permanent. Restarting the app and taking **one** snapshot on that same refusing camera reproduced
the jump on demand.

### What that establishes

**The stream costs the memory, not the decode.** A capture has to open `camera().live()` — a P2P pull,
with session setup and frame decrypt — before it can read the profile off the first keyframe and decide
to refuse. That crypto runs on libuv's threadpool, which is where arenas come from. So a snapshot that
produces nothing, in under a second, still ratchets the floor by an arena block.

Three consequences, and the first two are the ones that change decisions:

1. **Making the decoder cheaper does not help.** Every earlier line of enquiry — `MAX_DIMENSION`, asking
   the camera for a smaller stream, a lighter wasm decoder — was aimed at the decode, and the decode is
   not what is being paid for. `in-process-decoders.md` measured the decoder floor at 46 MB and that
   number is real, but it sits on top of an arena step the app takes just by opening the stream.
2. **"Try it and refuse cheaply" is not a design.** The refusal is correct, fast and remembered, and it
   still costs 24 MB the first time per camera. The only capture that costs nothing is one that never
   opens a stream.
3. It is a step, not a leak. The second attempt on that camera opens nothing (the refusal is
   remembered), and the arena set, once established, is the floor for the life of the process.

### What would actually avoid it

Knowing a camera's codec **without** streaming — which the SDK does not report today — or not attempting
the capture at all on a host with a limit this tight. A camera-side JPEG
([cmd-snapshot.md](./cmd-snapshot.md)) avoids it completely: no live pull, no decoder, no threadpool
crypto. That brief keeps gaining reasons.


## Correction (2026-09-10): the ceiling is 150 MB, flat

Athom, asked directly: an app is limited to **150 MB RSS**, and Node runs with
`--max-old-space-size=64`. There is no separate warning-then-stop pair — every table in this repo
written before this date reasons against "150 warn / ~160 stop" and is ~10 MB optimistic.

The heap cap matters on its own. At 28 MB of a 64 MB old space, V8 has little reason to collect, and
external Buffers — which is what video is — are not in old space at all. Nothing in the runtime
applies pressure to release them just because RSS is near its limit.

## Correction (2026-09-10): the decrypt is synchronous, so it is not threadpool work

Everything above blames libuv's threadpool, and the SDK half of that blame is **wrong**. Read the
source rather than inferring from the fingerprint:

- `transport/p2p/video.ts` decrypts a media frame with `createDecipheriv("aes-256-gcm", …)`,
  `setAAD`, `setAuthTag`, `update`, `final`, `Buffer.concat` — every one of them the SYNCHRONOUS form.
- `transport/p2p/p2p-session.ts` is the same throughout: `generateKeyPairSync`, the sync
  `privateDecrypt`, `randomBytes(12)` used for its return value.
- Nothing in `transport/p2p/` calls a crypto callback, `zlib`, or async `fs`.

Node dispatches to the threadpool for the CALLBACK forms. None are used, so the stream decrypt runs on
the main thread and contributes no thread contention at all. The werift half of the original claim was
real, but WebRTC is gone with the abandoned HLS design — which leaves the document's stated mechanism
with no source in this app.

**What the fingerprint fits instead**, and this is a hypothesis rather than a measurement: main-arena
FRAGMENTATION, not per-thread arenas. The decrypt allocates two or three frame-sized Buffers per frame
(`Buffer.concat([dec.update(body), dec.final()])`), at frame rate, for as long as a stream runs, and
access-unit assembly concatenates again. glibc grows the arena to the high-water mark of live chunks
and `free()` returns nothing to the OS unless the free block sits at the top of the heap, which after
thousands of interleaved frame allocations it generally does not.

**This changes the ask.** `MALLOC_ARENA_MAX=2` caps the NUMBER of arenas; it does nothing about
fragmentation inside one. If the mechanism is fragmentation, the request standing with Athom would not
have fixed this even if granted — jemalloc (which trims) would.

### The measurement that decides it, and it costs one stream

Per-thread arenas and single-arena fragmentation ratchet differently:

- **Fragmentation**: the floor rises to the high-water mark of one stream and then STOPS. A second
  stream reuses the same freed chunks and adds little or nothing.
- **Per-thread arenas**: each fresh burst adds another 20–30 MB block.

Measured on a Homey Pro 2026: cold idle **119 MB**, and a single watched stream settles the floor at
**149 MB**. Stream a second time and read the floor again. Unchanged at ~149 says fragmentation, and
the app is viable with a high floor; ~180 says arenas, and it is not viable without a platform fix.

## Downgraded 2026-12-14: memory outside V8 grows only 7 to 14 MB at start-up

Measured on a Homey Pro 2023 (glibc 2.36, Node 22) from the app's own start-up log lines. Peak RSS is
about 117 MB before this app's modules load and settles at 134 to 141 MB within 30 s. The V8 heap takes
most of that step, so memory outside V8 grows only 7 to 14 MB. That leaves no room for 20–30 MB arena
blocks at start-up.

What the kills were instead:

- mqtt.js built 65,536 small Buffers on the first packet: 11 to 13 MB. Fixed in the SDK
  ([eufy-sdk #771](https://github.com/mega-yfue/eufy-sdk/pull/771)).
- One oversized event picture: about 45 MB in one step. See `event-image-memory.md`.

The allocator may still keep freed memory after a stream. That was not measured again here. It is no
longer the first suspect, and nothing is asked of Athom for it.

## Addendum (2026-12-16): Homey Pro (2016–2019) is charged PSS + swap

Athom again: everything above is the Homey Pro 2023/2026. On a Homey Pro (2016–2019) the watchdog
counts **PSS + swapped memory**, not RSS — which is why this app reads ~44 MB there. The limit is
150 MB as well, with a grace the newer hosts were not described as having: one reading a minute, and
the app is stopped after two in a row above it (~2 minutes). Above **300 MB** it is stopped at once.

Node runs with `--max-old-space-size=64` there too, and at 44 of 150 that is the limit that binds: an
old space past 64 MB is a Node out-of-memory crash, independent of the watchdog.

