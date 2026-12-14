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
> That design is gone: the app depends on neither, and the app's own baseline is the SDK import alone.

On the consumer that prompted this, profiling shows a **125 MB idle RSS** — bare Node (46) + this
barrel (37) + the host runtime and app code (~42) — against a platform limit that warns at **150 MB**
and force-stops around **160 MB** (Homey Pro 2023 and 2026).

> **Corrected 2026-09-10.** Athom state the limit is **150 MB RSS**, flat — no warning-then-stop pair.
> Read every figure below against 150, not 160. It makes this document's case stronger, not weaker:
> the barrel import is the largest block an app controls, and there is ~31 MB of discretionary budget
> in total.

> **Measured on the device 2026-12-14** (Homey Pro 2023, arm64, Node 22): peak RSS is already about
> **117 MB before this app's modules load**, so before the SDK import. What that 117 MB is made of
> is unknown, because `/proc` is not readable there. So the import is not the largest block on the
> device, and trimming it further is low priority.
>
> **Node 26 with pointer compression, 2026-12-14** (Homey Pro 2026, arm64, Homey 13.7.0-rc.4, Node
> 26.15.0). Start-up numbers from the same log lines, Node 22 first, Node 26 second:
>
> | Reading | Node 22 | Node 26 |
> | --- | --- | --- |
> | Before this app's modules load: peak RSS / heap / held | 117 / 16 / 22 MB | 84 / 10 / 14 MB |
> | Settled after 30 s: peak RSS | 134 to 141 MB | 125 MB |
> | Settled after 30 s: heap / held | 34 to 36 / 38 to 42 MB | 23 to 24 / 25 to 27 MB |
> | Heap sample, alive after 60 s | 17 to 19 MB | 9 MB |
> | Homey's RAM graph, ten minutes after start | 127 to 135 MB | 123 to 125 MB |
>
> Not a clean pair: the Node 22 column is a Homey Pro 2023 and an app build without the bytecode cap.
> The first row is taken before the app's code runs, so that 33 MB is Node and the platform alone.

So 83 MB of the 125 is committed before a
line of consumer code runs, and the app has about 25 MB of room to do everything else in. That is not
enough: it crashes at idle, and an in-process snapshot decode (46 MB floor) does not fit at all.

**This barrel is the single largest controllable block in that budget.** Taking it from 37 MB to, say,
12 MB would put the app at ~100 MB idle and change both of those outcomes.

> **Update (2026-09-08): it is now +25 MB, measured, and a route to +13 is costed.** See *Measured per
> module* below. The `37` above was measured against an older SDK build and reproduces as `33` on the
> current one; the work took that to 25.
>
> **Update (2026-09-09): the bundle is written and measured at another 10 MB, and is in review as
> [eufy-sdk#130](https://github.com/mega-yfue/eufy-sdk/pull/130) rather than merged.** See *The one
> big lever, measured on a branch* below.

## Why the barrel is that big

`index.ts` re-exports everything: every capability module, the full param dictionary, the push
protobuf stack, the Tuya router, the WebRTC signaling primitives, the vacuum scene/schedule
catalogues. A consumer that wants `EufyMega` and three helpers evaluates all of it at import time —
there is no smaller door.

## Measured per module (2026-09-08) — the guesses below were wrong

**One fresh Node process per import**, RSS from `/proc/self/statm` — a `node -e` that reads statm
either side of a dynamic import, run once per module. A single process importing several modules in
sequence gives meaningless per-module deltas: the second import inherits the first's heap, interned
strings and warmed allocator. RSS rather than `heapUsed`, because what a memory-limited host kills a
process for is resident pages and `heapUsed` sees none of them.

> The script that produced this table is not in the SDK — tooling belongs in the workshop, not the
> library. Reproduce it with the one-liner above, or keep a copy in `mega_preview`.

| Import | Delta over a 46 MB bare node |
| --- | --- |
| `mqtt` alone | +19 MB |
| `protobufjs` alone | +10 MB |
| `werift` alone | +35 MB — **already lazy**, and the barrel number proves it |
| `jpeg-js` alone | +1 MB |
| the barrel, before this work | **+33 MB** |
| the barrel, after | **+25 MB** |

**The guesses in the previous version of this section were all cheap.** `model/param-dictionary` is
+1 MB, `capabilities/vacuum-clean` +2 MB, the Tuya router negligible. Guessing cost from source size
does not work: 4.5 MB of emitted JS becomes ~25 MB resident, and the ratio is not uniform.

### What was done

**`mqtt` and `protobufjs` now load on first use** (`eufy-sdk`, `transport/mqtt/engine.ts` and
`transport/protobuf.ts`). mqtt's two call sites already returned promises, so an `await import()` moved
inside them and no contract changed. protobufjs needed a different mechanism and the reason is worth
knowing: **its call sites are synchronous** — a wire parser driven by socket data, a data-point decoder
called from a message handler — so an async loader would have meant either making those paths async or
enforcing a load-first rule by throwing at runtime. `createRequire` defers the cost with neither. The
push subtree was also parsing its `.proto` documents at module scope; those parse once, on first use.

Barrel **+33 → +25**, transport +27 → +17, client +36 → +24.

> A dependency's standalone cost is not its marginal one. mqtt measures +19 alone but removing it took
> 5 off the barrel, because most of what it loads something else loads too. Only the barrel number is
> the number.

### Where the remaining 25 MB is

| | |
| --- | --- |
| `model/capabilities` (32 modules, 1.3 MB) | **+12 MB** |
| `transport/p2p/command-router` and what it pulls | **+12 MB** |
| everything else, overlapping | the rest |

Neither is a dependency — it is the SDK's own code being parsed and compiled. Capability *detection*
needs every module (you cannot know which apply until each has been asked), so a lazy registry would
mean splitting all 32 into a light descriptor and a heavy body: a real refactor, not a corner.

### The one big lever, measured on a branch

Written and measured, **not yet merged** — it is [eufy-sdk#130](https://github.com/mega-yfue/eufy-sdk/pull/130),
open against `beta-0.1.0`. Nothing below reaches this app until it lands, and the numbers are from
that branch rather than from the pinned SDK.

There, `npm run build` is `tsc` followed by `scripts/bundle.mjs`, which collapses the emitted tree into the
single ESM file `dist/index.js`. Runtime dependencies stay external, so the `mqtt` and `protobufjs`
lazy loads above survive the bundle rather than being inlined and evaluated at import.

Measured on this workstation — Node 22.22.2 x86-64, one fresh process per import, RSS from
`/proc/self/statm`, three runs each and stable to 0.5 MB:

| Shape | Barrel cost | `dist` JS | Files |
| --- | --- | --- | --- |
| the tree | +28.4 MB | 4.3 MB | 131 |
| bundled | **+18.3 MB** | 0.96 MB | 1 |

**−10.1 MB**, larger than the lazy-loading win: ~200 module records, per-file source maps and
compilation units collapse into one. The absolute numbers run ~3 MB above the table further up
because that one was taken on a different machine; the delta is what transfers, and it is the number
the estimate got right.

All 266 exports survive (`check:esm`), the 3364-test suite passes, and the consumer this brief was
written for validates at `verified` against the bundled package with no source change.

Minifying was costed at another ~2 MB and **not taken**: three consumers debug against this package,
and readable frames are worth more than the smaller half of the remaining win. The lever is still
there if the budget gets tight.

In its favour, unchanged: the package has exactly one entry point (`exports` has no subpaths), so no
consumer can load two copies and get two sets of the module-level caches the lazy loading introduced.
Declarations are untouched — `tsc` still emits the whole `.d.ts` tree, `exports.types` still points
into it, and only `.js` and `.js.map` are replaced — so `guard:seal` is unaffected.

### Still open, and additive

**A slim entry** (`@mega-yfue/eufy-sdk/client`) is now known to be worth ~1 MB — `client` costs +24
against the barrel's +25. Not worth doing.

## Rules that apply

`eufy-sdk/AGENTS.md`: no real device data in anything committed, and the SDK stays consumer-agnostic
— this brief names no consumer, and the numbers are from a plain Node process.
