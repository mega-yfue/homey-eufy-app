# The 20–30 MB RSS steps are probably malloc arenas — and `env.json` may be the lever

**Where the work lands:** this app first (an experiment is already in `env.json`), Athom second (the
platform-level answer). Community report of the same fingerprint:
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

## The experiment in env.json

`MALLOC_ARENA_MAX=2` caps the arena count (the classic container fix); `UV_THREADPOOL_SIZE=4` keeps
the thread count — and so the arena demand — down. **This only works if Homey injects `env.json`
into the process environment at spawn**, early enough for glibc's first allocation to read it. That
is exactly what the experiment tests:

1. Deploy with these values, stream for a few minutes, note the profiler floor.
2. Remove them, repeat.
3. A visibly lower floor/steps = arenas confirmed AND a usable lever. No difference = either Homey
   sets env after process start (glibc never saw it) or the theory is wrong — distinguish by logging
   `process.env.MALLOC_ARENA_MAX` at init: present-but-no-effect means "too late", absent means
   "never injected".

`app.ts` logs the value at init for exactly that reason.

## If it works, what to tell Athom

`MALLOC_ARENA_MAX=2` (or jemalloc) in the app-host spawn environment is a platform-wide RSS
reduction for every app with native-thread activity, and it costs one environment variable. The
community thread above is independent evidence this is not one app's problem.
