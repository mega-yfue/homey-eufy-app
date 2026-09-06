# The 20–30 MB RSS steps are probably malloc arenas — and only Athom holds the lever

> Status: **live, and reproduced again on 2026-09-06 with no in-process video at all** — see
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
steady climb during one WebRTC stream on top of a ~120 MB baseline.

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
