# What the in-process decoder actually does — measured

**Where the work lands:** this repo (the crop), and [`eufy-sdk`](https://github.com/mega-yfue/eufy-sdk)
(the geometry it crops with).

**Status:** answered for the decoder. **Unanswered for the fleet** — see the open question at the end,
which is the one that decides whether any of this runs on a real camera.

---

## Why

`lib/snapshot.ts` decodes a live keyframe in-process so an on-demand snapshot needs no `ffmpeg` binary —
the only route that works on a Homey Pro (measured refusing `execve`) and on Homey Cloud. Three things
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
publishes them under those names. A proper registry query finds several, and two of them decode
everything Broadway refuses:

| | Package | Artifact | Loaded RSS | 1080p decode | Against ffmpeg |
| --- | --- | --- | --- | --- | --- |
| H.264 **Baseline, Main, High** | `@gfld/compositor-ffmpeg-h264` | 1.8 MB (Apache-2.0) | **+16 MB** | 21–30 ms | **bit-exact** |
| **H.265** Main | `@hevcjs/core` | 261 KB wasm (MIT) | **+7 MB** | 91 ms | **bit-exact** |

Both are ffmpeg-grade decodes, both crop correctly on their own, and both run under Node — with shims:
the first is built for a browser worker and reaches for `self` and `location`, the second ships its
emscripten glue as CJS inside an ESM package, so it has to be loaded through `createRequire`. Neither
spawns anything, so both would work on Homey Cloud.

Three things to weigh before adopting either:

- **Memory.** +16 MB resident is not free on a host this app has already been killed on. That, not
  availability, is the real question now.
- **The `@gfld` wrapper is not shippable as-is.** `release()` frees three of its six allocations and
  `closeFrame` is never called, so its own `H264Decoder` leaks per instance. The wasm module underneath
  is fine; a thin wrapper of our own over it is the way in.
- **Licensing.** `@gfld/compositor-ffmpeg-h264` declares Apache-2.0 while being a port of ffmpeg's H.264
  decoder, which is LGPL at best. That needs answering before it ships, not after.

What remains true is the shape of the trade: Broadway covers Baseline in ~300 KB and near-zero resident
memory, and covering the rest costs megabytes of artifact and tens of megabytes of RSS. What is NOT true
is that the coverage is unavailable.

Until one of those lands, **the `ffmpeg` fallback has been removed** — no bundled binary, no
download into `/userdata`, no `PATH` lookup, and the SDK's `snapshotLive()` is not called. A Homey Pro
was already measured refusing `execve` for a byte-perfect static build and Homey Cloud never spawns
anything, so the fallback only ever ran on a self-hosted install; it cost every Homey a multi-megabyte
download to serve the hosts nobody runs. A camera whose stream Broadway refuses now has **no Snapshot
image**, and says so, instead of having one on some hosts and not others.

## The open question, which is the one that matters

**Nobody has measured what a eufy camera actually emits.** Everything above establishes that the decoder
is correct on Baseline and empty-handed on everything else; it says nothing about how often each case
occurs, because the fixtures are synthetic and the repo's original one is Broadway's own demo clip.

The SDK points the wrong way: `VideoCodec` is `"h264" | "h265" | "av1"`, `fmp4.ts` has an `hvc1`/`hvcC`
branch, and `webrtc/peer.ts` hardcodes an H.265 payload type as eufy's. If the fleet is H.265, or H.264
Main/High, the in-process path never runs and a Homey Pro has no Snapshot image at all.

`tools/probe-snapshot.ts` answers it against a real account in an afternoon: one line per camera with the
codec, profile, entropy, both geometries and the decode result. **Run it before any further work on this
path.** It now measures how many cameras have a Snapshot image at all, not merely which decoder they
land on — and if the answer is "few", the next move is the camera-side JPEG in
[cmd-snapshot.md](./cmd-snapshot.md), which is the only thing left that could change it.
