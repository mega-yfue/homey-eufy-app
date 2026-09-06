# What the in-process decoder actually does — measured

**Where the work lands:** this repo (the crop), and [`eufy-sdk`](https://github.com/mega-yfue/eufy-sdk)
(the geometry it crops with).

**Status:** answered. The fleet is H.265, so `@hevcjs/core` is the decoder that runs; Broadway stays for
H.264 Baseline. What is still unmeasured is the memory headroom on real hardware.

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

### The memory envelope, which is the real cost

Measured through the app's own code, in the units `lib/memory.ts` reports on Homey (V8 heap plus
external), for one 1080p H.265 capture:

```
before   20.5 MB
peak     77.7 MB   (+57)   decoder create ~23, decoded planes ~3, RGBA + jpeg-js the rest
after    22.2 MB   (+0)    on close
```

It returns to baseline on `close()`, and does so on most runs; on some it leaves ~24 MB behind, because a
`WebAssembly.Memory` grows and is never handed back. **+57 MB transient is a lot on a host this app has
already been killed on**, and it is why:

- a decoder is built **per capture** and closed on every exit path, including timeouts and refusals;
- `decode()` **accumulates** — called twice on one instance it answers two frames, three times three, and
  the memory climbs with them, so reuse is a leak rather than an optimisation;
- `lib/snapshot.ts` bounds the encode at `MAX_DIMENSION` (1280), stepping a 1080p frame to 960×540. The
  decoder's own heap is fixed by the stream, but the RGBA buffer and `jpeg-js` are not: at full size those
  two stages alone were +27 MB;
- the capture logs memory before and after, like every other media path here.

**This has not been measured on a Homey.** The numbers above are from x64 Node; the shape will hold, the
headroom is the unknown, and it is the first thing to check on real hardware.

## What is left

**The fleet is H.265** — reported by the maintainer from earlier work with jmuxer, and consistent with
everything in the SDK: `VideoCodec` is `"h264" | "h265" | "av1"`, `fmp4.ts` carries an `hvc1`/`hvcC`
branch, and `webrtc/peer.ts` hardcodes an H.265 payload type as eufy's. So the HEVC path is the one that
runs, and Broadway's is effectively dead code kept for the H.264 cameras that may exist.

Two things remain, and neither is about which decoder to use:

1. **Memory headroom on a real Homey.** +57 MB transient per capture is measured on x64 Node and not on
   the device. Nothing else in this app spikes like that.
2. **What each camera actually reports**, which the probe answers per unit rather than per fleet.

`tools/probe-snapshot.ts` answers it against a real account in an afternoon: one line per camera with the
codec, profile, entropy, both geometries and the decode result. **Run it before any further work on this
path.** It now measures how many cameras have a Snapshot image at all, not merely which decoder they
land on — and if the answer is "few", the next move is the camera-side JPEG in
[cmd-snapshot.md](./cmd-snapshot.md), which is the only thing left that could change it.
