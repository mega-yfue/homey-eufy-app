# The barrel import costs 37 MB before the first device resolves

**Where the work lands:** [`eufy-sdk`](https://github.com/mega-yfue/eufy-sdk). Measured, not
estimated; the numbers below reproduce with one command.

## The measurement

`/proc/self/statm` RSS on x86-64 Node 22, importing one module at a time:

| Step | RSS | Delta |
| --- | --- | --- |
| bare `node` | 45 MB | |
| `import '@mega-yfue/eufy-sdk'` | 82 MB | **+37 MB** |
| `import 'werift'` | 98 MB | +16 MB |
| `import 'jmuxer'` | 102 MB | +4 MB |

> The `werift` and `jmuxer` rows are from when the app imported them directly for in-app streaming.
> That design is gone: the app no longer depends on `jmuxer` at all, and `werift` reaches it only
> transitively through the SDK barrel (already counted in the `+37 MB`). The app's own baseline is now
> the SDK import alone.

On the consumer that prompted this, the platform enforces a per-app memory limit and profiling shows
a ~120 MB idle RSS — bare Node (45) + this barrel (37) + the host runtime and app code (~38). The
app is most of the way to its ceiling before it has resolved a single device, and one live stream's
working set on top is what kills it.

## Why the barrel is that big

`index.ts` re-exports everything: every capability module, the full param dictionary, the push
protobuf stack, the Tuya router, the WebRTC signaling primitives, the vacuum scene/schedule
catalogues. A consumer that wants `EufyMega` and three helpers evaluates all of it at import time —
there is no smaller door.

## What would help, in order of value per effort

1. **Lazy corners inside the SDK.** The Tuya router, the vacuum catalogues and the push protobuf
   tables are only needed when a matching device exists on the account; `await import()` at first
   use would take them out of every camera-only install's baseline. No API change.
2. **A slim entry** (`@mega-yfue/eufy-sdk/client`) exporting `EufyMega` and the types, for consumers
   that never touch the model internals. Additive; the barrel stays.
3. **Measure per-module first** — `node --experimental-import-meta-resolve` or simply statm deltas
   per sub-import — so effort goes at the actual heavy modules rather than the guessed ones.

## Rules that apply

`eufy-sdk/AGENTS.md`: no real device data in anything committed, and the SDK stays consumer-agnostic
— this brief names no consumer, and the numbers are from a plain Node process.
