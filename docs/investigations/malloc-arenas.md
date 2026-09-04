# The 20–30 MB RSS steps are probably malloc arenas — and only Athom holds the lever

> Status: dated. This was measured while the app streamed video **in-process** (the abandoned
> HLS/WebRTC design). Live video is now eufy's own RTSP and the app holds no stream, so the per-stream
> arena pressure below no longer arises from live video — a snapshot decode is the only remaining
> in-process media. The glibc finding and the `MALLOC_ARENA_MAX` tripwire in `app.ts` are kept because
> they still apply to any native-thread allocation (the SDK's own crypto included).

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

## What to tell Athom

`MALLOC_ARENA_MAX=2` (or jemalloc) in the app-host spawn environment is a platform-wide RSS
reduction for every app with native-thread activity, it costs one environment variable, and apps
demonstrably cannot set it themselves. The community thread above is independent evidence this is
not one app's problem.
