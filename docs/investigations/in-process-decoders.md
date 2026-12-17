# What the in-process decoder actually does — measured

**Where the work lands:** this repo (the crop), and [`eufy-sdk`](https://github.com/mega-yfue/eufy-sdk)
(the geometry it crops with).

**Status:** closed, and the answer was to stop decoding in this process. The document is kept as the
record of how that was reached, so read it forward: the early sections argue for `@hevcjs/core` and
Broadway, and the dated sections at the end are where hardware overturned them. Nothing described here
ships — `lib/hevc.ts`, `lib/hevc-worker.ts`, Broadway and the vendored JPEG encoder are deleted, and a
child `ffmpeg` (`lib/ffmpeg.ts`) is the only decoder. See [../plan/04-media.md](../plan/04-media.md)
for what the app does today.

---

## Why

`lib/snapshot.ts` decodes a live keyframe in-process so an on-demand snapshot needs no `ffmpeg` binary —
the only route that needs no binary at all — which matters on a Homey Pro, where a build landed in the
writable `/userdata` is measured refusing `execve`, and on Homey Cloud, which spawns nothing. Three things
about it were assumed rather than measured: whether the picture it produces is *correct*, what it does
when handed a profile it does not support, and whether a smaller or faster decoder exists.

Every number below is from decoding a synthetic keyframe and comparing, sample by sample, against
`ffmpeg`'s own decode of the same access unit. The vectors were generated, not captured — the questions
are about profiles and geometry, not about any camera:

```
ffmpeg -f lavfi -i testsrc2=size=WxH:rate=1 -frames:v 1 -c:v libx264 -profile:v PROFILE -f h264
```

## What was measured

| Vector | Broadway | h264decoder |
| --- | --- | --- |
| Constrained Baseline 560×304 (`tree.mp4`) | **bit-exact** (mad 0, max 0) | bit-exact |
| Constrained Baseline 1280×720 | **bit-exact** | bit-exact |
| Constrained Baseline 1920×1080 | bit-exact **once cropped** | same |
| Main 1920×1080 (CABAC) | no picture | no picture (`rc=3`) |
| High 1920×1080 (CABAC) | no picture | no picture (`rc=3`) |
| H.265 Main 1920×1080 | no picture | no picture (`rc=3`) |

Three findings, in order of how much they matter.

### 1. The picture is right. Broadway is bit-exact on Baseline

Zero mean absolute difference and zero maximum difference against `ffmpeg`'s decode, on every Baseline
vector. The "plausible-looking wrong picture" the module's own doc warns about is a real risk in general
but is **not** what this decoder does — which is worth knowing, because it was the stated reason for
several defensive decisions.

### 2. Broadway does not crop, and nothing downstream did either

`broadway-player`'s `Player/Decoder` hands back the **macroblock-aligned** buffer and reports its
dimensions. The only cropping in the package is in `YUVCanvas`, which needs a DOM and is deliberately
not loaded here. 1080 is not a multiple of 16, so:

> a 1920×1080 camera produced a **1920×1088** JPEG — the picture, plus 8 rows of encoder padding,
> labelled 1088 tall.

The committed 560×304 fixture cannot catch this: both of its dimensions are multiples of 16, so the
coded and display sizes coincide. `test/fixtures/baseline-1080p-keyframe.h264` exists so that it can.

**Fixed** by cropping to the window the stream declares. The offsets are a frame shape, so they come
from the SDK — `codedGeometry` already parsed the crop window and threw it away; it now carries the
coded size and the window alongside the display size, and `lib/snapshot.ts` reads the picture out of
the coded plane rather than copying and trimming. Cropped output is bit-exact against `ffmpeg`.

### 3. The alternative decoders are the same decoder, and none covers Main or High

Both npm candidates are forks of the same lineage:

- **`tinyh264`** (390 KB) — a fork of `h264bsd`. Its README: *"Profile must be constrained-baseline or
  baseline."*
- **`h264decoder`** (140 KB) — built from `tinyh264`. Smaller, WebAssembly rather than 2015 asm.js,
  clean ESM with no `print`/`printErr` globals, and about 1.6× faster (13 ms vs 22 ms for a cold 1080p
  decode on x64).

**Not adopted.** The speed is irrelevant for an on-demand snapshot, the coverage is identical, and it is
a single-maintainer package that relicenses a derivative as ISC while shipping no licence file.
Broadway is BSD-3-Clause with the provenance intact. If the asm.js warm-up ever becomes the problem on a
Homey's ARM core, this is the swap to make and it is a drop-in.

**Correction — there are wasm decoders that cover Main, High and HEVC.** An earlier revision of this file
claimed there were none. That was wrong, and it was wrong because the search was bad: `npm search` ranks
poorly for this, and guessing package names (`openh264`, `libde265`) found nothing because nobody
publishes them under those names. A proper registry query finds several:

| | Package | Artifact | 1080p decode | Against ffmpeg |
| --- | --- | --- | --- | --- |
| H.264 **Baseline, Main, High** | `@gfld/compositor-ffmpeg-h264` | 1.8 MB, Apache-2.0 | 21–30 ms | **bit-exact** |
| **H.265** Main | `@hevcjs/core` | 261 KB WASM, MIT | 64–93 ms | **bit-exact** |

**`@hevcjs/core` is now what this app uses**, because the fleet is H.265 (reported by the maintainer from
prior work with jmuxer, and consistent with the SDK's own `hvc1`/`hvcC` branch and its hardcoded
`h265Pt: 97`). It returns tight planes at the display size — the conformance window is already applied,
so unlike Broadway there is nothing to crop.

`@gfld/compositor-ffmpeg-h264` is **not** adopted. It would only add H.264 Main and High, which nothing on
this fleet emits, and it costs more than the HEVC decoder on every axis: +16 MB resident, a wrapper that
frees three of its six allocations and never calls `closeFrame`, and an Apache-2.0 declaration on a port
of ffmpeg's LGPL H.264 decoder. Recorded here so the next person does not re-derive it.

### Loading `@hevcjs/core` under Node

Its `wasm/hevc-decode.js` is CommonJS — it calls `require("node:fs")` and reads `__dirname` to find its
own `.wasm` — but it sits inside a `"type": "module"` package. So Node's ESM loader cannot run it (no
`module.exports` to bind) and `require()` cannot either (the package type wins and it is parsed as ESM).
`new Function` and `vm.compileFunction` both hand back the factory and then fail INSIDE it on that
`require`, with `ERR_AMBIGUOUS_MODULE_SYNTAX`.

`Module.prototype._compile` is what compiles a source string as CommonJS with a real `require`,
`__dirname` and `__filename`. It is a Node internal, it is what every source-transform loader uses, and
its failure mode is loud rather than a wrong picture. The result goes on `globalThis.HEVCDecoderModule`,
which is the hook the package's own `create()` checks first — so nothing reaches into its internals.

> **Read `malloc-arenas.md` first.** Everything below measures the DECODER, and the decoder turned out
> not to be the dominant cost on a Homey Pro: opening the live stream a capture needs in order to read
> the profile takes a permanent ~24 MB arena block on its own, whether or not anything is decoded. The
> numbers here are still right, and they are no longer the whole bill.

### The memory envelope — and why the feature does not fit

Measured through the app's own code, in the units `lib/memory.ts` reports, for one 1080p H.265 capture:

```
before   20.5 MB
peak     77.7 MB   (+57)   decoder create ~23, decoded planes ~3, RGBA + jpeg-js the rest
after    22.2 MB   (+0)    on close
```

### The peak was never the problem — it does not settle (2026-09-08)

Everything above measures ONE capture. Measuring five changes the conclusion. Both runs below start
from a 46 MB bare Node, load the compiled `lib/hevc.js`, and decode the same 1080p H.265 keyframe five
times:

| | in-process, a decoder per capture (today's design) | decode in a worker, terminated after each |
| --- | --- | --- |
| after 1 | 87 MB | 61 MB |
| after 2 | 111 MB | 79 MB |
| after 3 | 137 MB | 83 MB |
| after 4 | **160 MB** | 85 MB |
| after 5 | 119 MB *(the allocator finally gave some back)* | **85 MB, flat** |

**Today's design does not settle.** It sawtooths upward — +41, +24, +26, +23 — and reached 160 MB, which
is the Homey Pro forced-stop figure, in four captures from a bare Node. The occasional collapse is
glibc returning arenas on its own schedule, not the app releasing anything.

`destroy()` cannot help, and the module doc on `lib/hevc.ts` already says why without drawing the
conclusion: **a WebAssembly memory grows and never shrinks.** Each capture builds a fresh instance whose
heap climbs to ~20 MB and is then abandoned; the process keeps the high-water mark and the next capture
starts a new one. Reusing one decoder is worse, not better — measured at +13 to +25 MB per `decode()`,
monotonically, because it accumulates frames.

**A worker settles.** `node:worker_threads` gives the decode its own isolate and its own WebAssembly
memory, and `terminate()` returns both to the OS. Captures 3, 4 and 5 cost +4, +2 and +0 MB; the
transient peak is ~25-30 MB above the settled figure and is gone when the worker exits.

So the fix for the crash is not a smaller picture or a cheaper decoder. **It is putting the decode
somewhere it can be reclaimed**, and `MAX_DIMENSION` was never going to reach it.

### What is still open

> Answered on 2026-09-09— see [Building it: the encode was the other half](#building-it-the-encode-was-the-other-half-2026-09-09) at the end of this document. The worker alone did **not** settle end to end.

The worker bounds the growth; it does not make the feature free. On a 46 MB bare Node the settled cost
is **+39 MB** and each capture spikes ~30 MB above that — and the app's own idle is far above a bare
Node's, with the live stream's ~24 MB arena block (`malloc-arenas.md`) still charged on top because a
capture needs a keyframe. Whether the steady state clears the 150 MB warning on a Homey Pro is
**unmeasured**, and the deltas above are what transfer between hosts, not the absolute numbers.
`headroomFor` stays.

**The peak is a floor, not a function of the picture.** The obvious response to +57 MB is to ask the
camera for a smaller stream. Measured, that does almost nothing:

| Stream | Still | Peak |
| --- | --- | --- |
| 640×360 | 640×360 | **+46.2 MB** |
| 1280×720 | 1280×720 | +55.6 MB |
| 1920×1080 | 960×540 | +56.1 MB |

Cutting the picture to a ninth of the pixels saves about ten megabytes. The rest is the WASM module's
own heap, which emscripten allocates at a fixed initial size when the decoder is created and which no
caller can influence — so **in-process H.265 decoding costs ~46 MB on this platform before it has looked
at a single macroblock.** `MAX_DIMENSION` still earns its place (it is most of what separates 46 from
57, and it bounds `jpeg-js`), but it cannot bring this under a ceiling.

Now put that against the ceiling. Athom confirm the watchdog kills on `mem.rss` and the limit is not
moving (`malloc-arenas.md`). Measured on the reference Homey Pro 2026:

```
125 MB   idle RSS, measured with `homey api apps get-app-usage --id com.eufy --json`
150 MB   "Memory Warning Limit Reached" (Homey Pro 2023 and 2026)
~160 MB  forced stop
```

That leaves **25 MB to the warning and 35 MB to the kill**, and the decoder's floor is 46 MB. So a
snapshot does not fit — 125 + 46 is past the forced stop, at any resolution.

The floor under the 125 is not soft either: bare Node is 46 MB and the SDK barrel import is 37 MB
(`sdk-import-cost.md`, reproduced), so 83 MB is committed before a line of this app's own code runs.

**So the in-process H.265 snapshot cannot ship as things stand.** Not "is risky": the arithmetic does not
close. But the gap is 11 MB, not a chasm, and both sides of it can move:

- **The baseline can come down.** At a 100 MB idle the sum is 146 MB and the feature fits under the
  warning. The 37 MB barrel is where that would come from — see `sdk-import-cost.md`.
- **The app already crashes at idle without any snapshot**, which says the 125 is not stable either. That
  is the first problem, and it is not this feature's.

Until one of those moves, the code is correct — bit-exact and tested — and belongs behind a decision
about where it runs. A self-hosted install has no per-app limit at all.

That leaves the camera-side JPEG as the only route to a snapshot on an H.265 camera on this hardware.
It stops being a nice-to-have: see [cmd-snapshot.md](./cmd-snapshot.md).

## What is left

**The fleet is H.265** — reported by the maintainer from earlier work with jmuxer, and consistent with
everything in the SDK: `VideoCodec` is `"h264" | "h265" | "av1"`, `fmp4.ts` carries an `hvc1`/`hvcC`
branch, and `webrtc/peer.ts` hardcodes an H.265 payload type as eufy's. So the HEVC path is the one that
runs, and Broadway's is effectively dead code kept for the H.264 cameras that may exist.

Two things remain, and neither is about which decoder to use:

1. **Where this may run at all.** The arithmetic above says: not on a Homey Pro. A self-hosted install
   has no per-app limit and is where this code is useful today.
2. **The camera-side JPEG** ([cmd-snapshot.md](./cmd-snapshot.md)), which is now the only path to a
   snapshot on the hardware most users have. It needs a packet capture, not more code.
3. **What each camera actually reports**, which the probe answers per unit rather than per fleet.

`tools/probe-snapshot.ts` answered it against a real account in an afternoon: one line per camera with
the codec, profile, entropy, both geometries and the decode result. **That measurement is what any
further work on this path should start from** — how many cameras have a Snapshot image at all, not
merely which decoder they land on. If the answer is "few", the next move is the camera-side JPEG in
[cmd-snapshot.md](./cmd-snapshot.md), which is the only thing left that could change it.

The probe was removed in the tools cleanup; it ran `lib/snapshot.ts` over `lib/video-profile.ts` per
camera, so restoring the measurement means writing that loop again rather than recovering a lost
capability. Its history is in git.

## Building it: the encode was the other half (2026-09-09)

The worker landed, and the first end-to-end measurement through `SnapshotDecoder` did not settle:

```
baseline 80 MB
capture 1   peak 167   settled 138
capture 2   peak 193   settled 144
capture 3   peak 192   settled 162
capture 4   peak 204   settled 175
capture 5   peak 218   settled 171
```

Still climbing, and past the forced stop. The section above measured the decode in isolation; the real
path also runs `toStill` — the YUV→RGBA conversion and the JPEG encode — and that ran **in the parent**,
on planes the worker had just handed back. Moving the decode out and leaving the encode in moved half
the problem.

So the worker's unit of work became the whole pipeline: access unit in, JPEG out. `lib/still.ts` exists
for exactly that — it is the encode, split out of `lib/snapshot.ts` with no dependency on the SDK or the
decoder, so `lib/hevc-worker.ts` can import it without dragging a second copy of the app into the second
isolate. What crosses the thread boundary now is ~55 KB, not ~6 MB of planes.

Re-measured, same script, same fixture:

```
baseline 83 MB
capture 1: 960x540 jpeg 55KB   peak 165   settled  90  (+7)
capture 2: 960x540 jpeg 55KB   peak 173   settled  98  (+8)
capture 3: 960x540 jpeg 55KB   peak 180   settled 105  (+7)
capture 4: 960x540 jpeg 55KB   peak 181   settled 106  (+1)
capture 5: 960x540 jpeg 55KB   peak 182   settled 107  (+1)
```

**It settles.** +7 MB a capture while the allocator warms, then +1. The in-process path added ~25 MB a
capture and never stopped.

### Where the peak actually goes

RSS sampled inside the worker, one capture, on a 46 MB bare Node:

| Stage | RSS | Δ |
| --- | --- | --- |
| parent, before the worker | 46 | |
| worker isolate booted | 60 | +14 |
| `lib/hevc.js` loaded | 61 | +1 |
| decoder created | 66 | +5 |
| **decode** (1080p H.265) | 97 | **+31** |
| **encode** (960×540 JPEG) | 138 | **+41** |
| parent, after `terminate()` | 65 | −73 |

The encode is the single biggest term — larger than the WASM decode — and it is **flat in the picture's
size**. Measured in fresh processes, one `jpeg-js` encode costs:

| Size | JPEG | RSS cost |
| --- | --- | --- |
| 480×270 | 4 KB | +41 MB |
| 640×360 | 6 KB | +38 MB |
| 960×540 | 14 KB | +40 MB |
| 1280×720 | 25 KB | +44 MB |
| 1920×1080 | 55 KB | +44 MB |

A 480×270 encode costs as much as a 1080p one. The reason is in `jpeg-js/lib/encoder.js`: the exported
`encode()` does `new JPEGEncoder(quality)` on **every call**, and that constructor runs
`initHuffmanTbl()` and `initCategoryNumber()`, which build ~32k small arrays in a 65535-slot table
before a pixel is read. Constructing one encoder and reusing it costs +25 MB once and ~+13 per encode
after — but the class is not exported, and a worker that lives for one capture has nothing to amortise
it over anyway.

This corrects a claim the section above makes: `MAX_DIMENSION` does **not** bound `jpeg-js`. It bounds
the RGBA buffer (8.3 MB at 1080p, 2 MB at 960×540) and nothing else.

### What this changes for the ceiling

The numbers to carry are the peak and the settled step, not the absolutes:

- **Peak: ~+90 MB** above whatever the app is using when a capture starts, for a few hundred ms —
  ~14 isolate, ~35 decode, ~40 encode. A worker thread shares the process's RSS, so the watchdog sees
  all of it.
- **Settled: ~+1 MB** per capture once warm, plus the live stream's ~24 MB arena block on the first
  open (`malloc-arenas.md`).

`SNAPSHOT_COST_MB` in `lib/camera-device.ts` moved 80 → 115 to match, and `headroomFor` now counts work
in flight: without that, two cameras asked in the same tick both read the same free memory, both pass,
and both spend ~90 MB. Four cameras on one dashboard makes that ordinary rather than rare.

**The remaining exposure is the peak, not growth.** An app idling at 125 MB still cannot take a snapshot
— 125 + 90 is past the forced stop — so the conclusion of the section above stands on a Homey Pro at
today's idle. What changed is that it is no longer a ratchet: a capture that fits no longer leaves the
app permanently closer to being killed, and the gate refuses the one that does not.

Two levers remain, in order of size:

1. **The 40 MB encode.** It is a fixed cost in a third-party encoder that allocates per call.
   **Done — see the next section.**
2. **The baseline**, unchanged from above: the SDK barrel import is now +24 MB rather than +36
   (`sdk-import-cost.md`), and bundling would take it to ~13.

## The 40 MB was one table (2026-09-09)

`jpeg-js@0.4.4`'s exported `encode()` constructs a `new JPEGEncoder(quality)` on **every call**, and
that constructor runs `initCategoryNumber()`, which fills a 65535-slot array with ~32k freshly
allocated two-element arrays. Measured on its own, in a fresh process, building that one table:

| | RSS |
| --- | --- |
| as upstream writes it (`Array` of `Array`) | **+24.9 MB** |
| the same values as `Uint16Array`/`Uint8Array` | **+2.4 MB** |

That is the whole of the flat cost. It is charged before a pixel is read, which is why a 480×270 encode
was measured costing as much as a 1080p one.

`lib/vendor/jpeg-encoder.ts` is upstream's encoder with that table typed — six hunks, three of them the
table, two the `writeBits` call sites that read it, one the ESM export. A diff against
`node_modules/jpeg-js/lib/encoder.js` shows nothing else.

| | stock | vendored |
| --- | --- | --- |
| one 960×540 encode | +41.0 MB | **+8.5 MB** |
| encode stage inside the worker | +41 | **+11** |
| capture peak, end to end | +90 (abs 182) | **+50 (abs 150)** |
| settled over 5 captures | 106 MB | 105 MB |
| encode time, real 1080p keyframe | 80.3 ms | **59.8 ms** |

**The bytes are identical.** Verified over 120 cases — 6 sizes × 4 content kinds × 5 qualities — plus
the real 1080p keyframe through `toStill`: same 55,980 bytes, same SHA-256. `test/jpeg-encoder.test.ts`
keeps it that way, and was checked by mutation: an off-by-one in one `bitcodeVal` entry, and a
one-bit-short `writeBitsVL`, each fail all five cases.

Two things this does NOT do, against what was expected of it:

- **It does not remove `jpeg-js` from the bundle.** It leaves the app's `dependencies` (the encode was
  the only use; `decode` is test-only), but the SDK depends on `jpeg-js` for its **decoder** —
  `transport/http/decodeImageV2.ts`. The package still ships.

  > **Answered, 2026-09-17, and it was the same allocation shape.** That decoder used to ask
  > `jpeg-js` "does the scan fill this frame?" about thirty times per thumbnail and then re-encode the
  > result, and it cost **+45 MB of RSS per thumbnail, permanently** (glibc keeps the arenas — see
  > [malloc-arenas.md](./malloc-arenas.md)), which is what killed this app with *Memory Warning Limit
  > Reached* after a detection push. The SDK now reads the geometry out of the thumbnail's
  > entropy-coded scan instead (`transport/http/jpeg-scan.ts`), decodes one frame as a probe, and
  > re-encodes nothing: **+0.4 MB and ~6 ms per thumbnail**. The encoder, not the decoder, was the
  > expensive half — `jpeg-js`'s `encode` alone costs ~40 MB of RSS on first use.
- **It does not make a snapshot fit on a Homey Pro at today's idle.** 125 + 50 is still past the forced
  stop. It moves the gate from "needs 90 MB free" to "needs 50" — an app idling under ~110 rather than
  under ~70 — and `SNAPSHOT_COST_MB` moved 115 → 75 to match. The baseline is the blocker.

What is left in the peak: ~14 MB for the worker isolate, ~35 MB for the HEVC decoder's WASM heap (fixed
at creation, and no caller can influence it), ~11 MB encode. Nothing cheap remains in it.

## The idle reading, measured (2026-09-09)

`homey api apps get-app-usage --id com.eufy --json`, at idle, on the reference Homey Pro:

```
rss          116.2 MB
pss           75.5 MB
sharedClean   49.6 MB   (43% of rss)
```

**116 MB, not the 125 this document has carried.** That earlier figure was taken when the SDK barrel
cost ~36 MB on import; it is ~24 since `sdk-import-cost.md`'s lazy-load change merged, and the idle
moved with it.

It is still not enough. A capture peaks at ~50 MB above whatever the app is using when it starts, and
the FIRST one on a cold app pays another ~24 for the live stream's glibc arena block
(`malloc-arenas.md`), which is never returned:

| | idle | + capture peak | vs 150 warn / ~160 stop |
| --- | --- | --- | --- |
| today | 116 | 166 | past the forced stop |
| with SDK bundling (−11) | 105 | 155 | under the stop, inside the warning band |
| first capture, cold (+24 arena) | 116 | 190 | past the forced stop |

So bundling does not settle it either; it buys "a capture spends its duration in the warning band"
rather than "a capture kills the app". Whether that ships is a product call, not a measurement.

### It is `rss`, and that closes the question

Confirmed by the maintainer: the watchdog charges `rss`, not `pss`. So the 49.6 MB of `sharedClean` —
the Node binary and the shared libraries every app on the host maps, 43% of this app's budget — counts
against it, and there is nothing an app can do about that.

> **Scope (Athom, 2026-12-16): that is the Homey Pro 2023/2026.** A Homey Pro (2016–2019) is charged
> **PSS + swapped memory**, so there the shared pages count pro rata and the `pss` row above is the one
> to read — this app shows ~44 MB on that hardware. Its limit is also 150 MB, enforced after two
> one-a-minute readings above it and at once above 300 MB; the 64 MB old space is the limit that binds
> there. See the addendum in `malloc-arenas.md`.

A second reading, with every open branch combined:

```
rss          118.9 MB      (idle, all pending work merged)
pss           78.2 MB
sharedClean   49.6 MB
```

| | idle | + capture | vs 150 warn / ~160 stop |
| --- | --- | --- | --- |
| today, warm capture | 118.9 | 169 | **past the forced stop** |
| today, first capture cold (+24 arena) | 118.9 | 193 | **past the forced stop** |
| with SDK bundling (−11), warm | 108 | 158 | inside the warning band |
| with SDK bundling (−11), first cold | 108 | 182 | **past the forced stop** |

**So the on-demand H.265 snapshot does not ship on a Homey Pro, and no remaining memory work closes
it.** The gap to the first capture is ~35 MB after every lever this document knows about, and the
capture's own floor is ~50: ~14 for the worker isolate, ~35 for the WASM heap the decoder fixes at
creation, ~11 for the encode. There is no arithmetic that gets there.

That is the same conclusion this brief reached before the worker existed. What the worker changed is
the failure mode, and that part is not cosmetic: the feature used to be a RATCHET, adding ~25 MB
permanently per capture until the app died regardless of headroom. It now settles at +1 MB, which is
what makes it safe to carry in the tree behind `headroomFor` — refused on a Pro, working on a host
with no per-app limit, rather than a landmine everywhere.

### What a Homey Pro actually gets

The **Event image**: the retained push thumbnail, which needs no decoder, no live stream and no P2P
pull.

This paragraph used to say it cost "~48 MB for its first reconstruction and nothing after". The second
half was wrong, and it is the reason the app was killed in the field: each v2 thumbnail ran its own
geometry search, so the ~45 MB was charged **again on every detection push that carried one**, and
none of it came back. Measured back to back on the SDK's fixtures: +45.5 MB, then +39.5 MB. Fixed in
the SDK (`transport/http/jpeg-scan.ts`) on 2026-09-17 by taking the geometry from the entropy-coded
scan rather than from ~30 candidate frame decodes, and by splicing a corrected header onto the
camera's own scan rather than re-encoding the picture: **+0.4 MB and ~6 ms per thumbnail**, with a
~13 MB one-off on the first one in a process for JIT warm-up. That is the snapshot story on this
hardware, and it now costs what the paragraph always claimed.

### The one idea left — and the probe that got it wrong twice (2026-09-09)

A worker THREAD shares the process's `rss`. A forked CHILD PROCESS does not. If the watchdog charges
only the app process, moving the decode into a short-lived child takes the capture's cost off the books
entirely rather than shaving it.

`lib/child-probe.ts` was written to measure that, and answered `ENOENT` for everything — Node at every
path, `/bin/sh`, `busybox`, and a 129-byte static interpreter-free aarch64 ELF tried from both the app
bundle and `/userdata`, **including the three whose files demonstrably existed at the path given.** That
was read here as "an app cannot execute anything on a Homey Pro". It is not true.

`martijnpoppen/com.eufylife.security` ships `bin/ffmpeg-arm64` (59 MB), `bin/ffmpeg-arm32` (29 MB) and
`bin/mediamtx` (43 MB) inside the app bundle, resolves them relative to `__dirname`, and runs them in
production. So execution works. The difference is one option:

```js
spawnSync(binPath, ['-version'], { timeout: 5000 })   // that app — default pipes
spawn(command, args, { stdio: 'ignore' })             // this probe — every attempt
```

`stdio: "ignore"` makes libuv open `/dev/null` for each ignored descriptor. That namespace has no
`/dev/null` — no `/bin/sh`, no `PATH`, and `process.execPath` names a path not on disk — so the spawn
fails before it ever looks at the target, and reports the failure as `ENOENT` against the command. A
uniform ENOENT across files that exist was the clue, and it was read as a platform verdict instead of
as a defect in the measurement.

The probe now defaults to pipes, sets an explicit `cwd`, logs whether `/dev/null` and the inherited
`cwd` exist, and re-runs every candidate that is on disk under each stdio/cwd combination — so a future
ENOENT can be attributed rather than assumed.

### What the corrected probe measured

```
linux/arm64, node 22.23.2
cwd /app (on disk: true), /dev/null false, / true
execPath /app-process-node/node (on disk: false)
PATH (unset)
  bundled binary     stdio "pipe", cwd /   ok
  bundled binary     stdio "inherit"       ok
  bundled binary     stdio "ignore"        ENOENT
  /userdata binary   stdio "pipe", cwd /   ok
  /userdata binary   stdio "inherit"       ok
  /userdata binary   stdio "ignore"        ENOENT
  /userdata script   (every combination)   ENOENT
```

`/dev/null false` is the confirmation: the hypothesis and the isolated result agree on the same binary
in the same run, which is as clean as this gets.

**Settled:**

- **A binary runs — from the app bundle AND from `/userdata`.** The older claim that a Homey Pro
  refuses `execve` for a static build landed in `/userdata` is measured false. That matters: a binary
  can be DOWNLOADED once rather than shipped, which is what `com.eufylife.security` does for
  architectures it has no bundled build for, and it makes ~88 MB of bundle optional rather than the
  price of entry.
- **`stdio: "ignore"` is poison here** and must never appear in this app.
- **A Node child is out.** `process.execPath` names a path not on disk and no `node` exists anywhere on
  the filesystem, so `lib/hevc.ts` cannot move into a child. Only a self-contained binary can.
- **A shell script is out**, whatever the stdio: its shebang has no interpreter to resolve.

### A child's memory is NOT charged to the app (2026-09-09)

Measured with a real `ffmpeg`, downloaded to `/userdata` and run on the reference Homey Pro. A 1080p
x264 pipeline held open for two minutes, while the app logged itself every ten seconds:

```
BEFORE                     heap 14, external 4 MB
after download+version     heap 27, external 22 MB
decoded a 1080p H.265 keyframe to 29 KB in 201 ms
after one decode           heap 28, external 5 MB
DURING (x12, over 120s)    heap 29-43, external 4-6 MB
sustained run ended: code 0 after 119635 ms
AFTER                      heap 29, external 4 MB
```

`get-app-usage` read **~140 MB RSS** during the hold, against a **118.9 MB** idle. A 1080p x264 encoder
running for two minutes has a working set well over 100 MB; had it been charged, the reading would have
been 250 MB or more.

Most of the +21 is this probe's own doing, not the child's: the parent streamed 56.7 MB through
`node:zlib` and a tar reader, which is exactly the `heap 14 → 27` and `external 4 → 22` in the log
above. A snapshot path spawning a binary already on disk pays none of it.

**So the cost of a decode can be moved off this app's books entirely** — by a binary, since
`process.execPath` is unusable and no Node exists to fork.

### The snapshot was already off for a different reason

The same run says, once per camera:

```
no Snapshot image on this host: this platform reports no memory limit and no usage,
so headroom cannot be shown
```

That is `headroomFor` taking its fail-closed branch, and it is not the ~50 MB arithmetic this document
has spent pages on. **On this Homey Pro `lib/memory.ts` can read nothing at all** — the `DURING` lines
carry `heap` and `external` and no `rss` or `container`, because libuv, `/proc/self/statm`,
`/proc/self/status` and both cgroup layouts all fail there. The gate refuses because it cannot
demonstrate room, not because it has measured that there is none.

So the Snapshot image has been absent on this hardware for every camera regardless of what a capture
costs. Whatever replaces the decode has to reckon with that gate too: a cost of ~0 still fails a gate
that fails closed on no reading.

## The snapshot, decoded in a child (2026-09-09)

`lib/ffmpeg.ts` fetches a musl static `ffmpeg` into `/userdata/bin` on first use and decodes one
access unit per capture: Annex-B in on stdin, JPEG out on stdout, nothing on disk. `snapshot.ts`'s
`ffmpegFirstDecoder` prefers it and falls back to the worker where it cannot be had — Homey Cloud
spawns nothing, and an architecture with no published build has none either — so the platform never
has to be named.

End to end through `SnapshotDecoder`, five captures, against the same harness that measured the
worker path:

| | worker (in-process) | `ffmpeg` child |
| --- | --- | --- |
| peak per capture | +50 MB | **+1 MB** |
| settled per capture | +1 MB | **+0 MB** |
| wall clock | ~150 ms | ~400 ms (incl. spawn) |
| output | 960x540, 55 KB | 1280x720, 51 KB |

The decode is slower per capture and costs the app nothing, which is the trade the whole document has
been looking for. `SNAPSHOT_COST_CHILD_MB` is 25 — the live stream's arena block, which any snapshot on
any path pays once, plus kilobytes each way — against 75 for the in-process path, and `capture()`
resolves which one applies before it gates.

### Downloaded, not bundled

A Homey Pro needs one build and a self-hosted install may need another; shipping every architecture to
every install costs tens of megabytes for a file most will not run. `/userdata` is writable and
executable, so the binary is fetched once (57 MB, 6.7 s measured on a Pro) and cached. The cost is a
first snapshot that needs network and takes a few seconds longer; every later one is free.

### The gate is gone, and the probes with it

`headroomFor` and its reservation are removed. What it could read was a cgroup, on a host whose kill is
a userspace watchdog reading `mem.rss`; on the reference Homey Pro it could read **nothing** — no
`rss`, no `container` — so it took its fail-closed branch and refused every camera on that hardware,
which is why there was no Snapshot image there at all. With the decode in a child costing this process
about a megabyte, there is no longer a cost worth gating, and a gate that refuses everything it cannot
measure is worse than none.

The trade, stated plainly: on a host where `ffmpeg` cannot be had, the worker fallback still peaks
~50 MB and nothing now stops it. That path is Homey Cloud and unsupported architectures, and it was
already refused on any host where the gate could read anything.

`lib/child-probe.ts`, `lib/ffmpeg-probe.ts`, the static test binaries and the Diagnostics settings
fields are deleted. Each answered its question — an app can execute a binary from the bundle or
`/userdata` but cannot fork Node; `stdio: "ignore"` fails every spawn for want of `/dev/null`; a
glibc build dies for want of `/dev/urandom`; a child's memory is not charged — and those answers live
here and in `AGENTS.md` rather than in code nobody runs twice.

### The refusal was Broadway's, not the app's (2026-09-09)

A camera on the reference fleet reports:

```
no snapshot for this camera: H264 High CABAC — the in-process decoders handle H.265,
and H.264 Baseline without CABAC
```

`supportedBy()` is Broadway's capability — Constrained Baseline, no CABAC — and it was standing in for
the app's. `ffmpeg` decodes every profile of both codecs, so on a host that has one, that camera was
being refused a snapshot it could perfectly well have had. Verified end to end, through
`SnapshotDecoder`, on a synthetic `-profile:v high -coder 1` keyframe: **640x360, 18 KB**.

So the refusal is now a property of the HOST rather than the stream: it fires only where the
in-process decoders are what will run. AV1 stays refused everywhere — `ffmpeg` can decode it, but raw
AV1 is a stream of OBUs rather than Annex-B and the demuxer differs, and nothing here has seen one of
these cameras send it.

The demuxer follows the codec, and that is the whole of what makes it work. Fed to the H.265 demuxer
the same H.264 bytes decode to **nothing at all, silently** — no error, no picture — which is exactly
the failure that ships as "snapshots don't work on that camera" and is why there is a spec asserting
both directions.

`captureStill` also resolves the binary BEFORE it opens a stream. Resolving it can mean a 57 MB
download, and doing that from inside `feed()` would hold a live camera open — a battery and a media
session spent on waiting.

## Both in-process decoders are gone (2026-09-09)

`lib/hevc.ts`, `lib/hevc-worker.ts`, Broadway, and the vendored `jpeg-encoder.ts` that existed to turn
their planes into JPEGs are deleted, along with `@hevcjs/core`, `broadway-player` and `jpeg-js` as
runtime dependencies. The app has **one** runtime dependency now, the SDK, and one decoder.

Everything above is the record of why they were worth keeping while they were the only option. Two
facts ended that:

- **`ffmpeg` in a child costs ~1 MB a capture; they cost ~50.** That gap is the whole of this document.
- **They covered less than it does.** Between them: H.265 anything, and H.264 Constrained Baseline
  without CABAC. `ffmpeg` decodes every profile of both — and a camera on the reference fleet streams
  H.264 High with CABAC, which neither could touch.

Keeping them as a fallback was the obvious move and is not what was done. A fallback that is slower to
reach for, costs fifty times as much, decodes fewer streams, and runs on no host that the primary
cannot serve is not insurance — it is a second implementation to keep correct, and three decoders were
what made the snapshot path hard to reason about in the first place.

**The cost, stated:** Homey Cloud spawns nothing, so a Cloud install has no Snapshot image at all. Its
cameras still show the Event image, which needs no decoder. That is the trade, taken deliberately.
