# 4 · Media

Live video is **eufy's own RTSP server, and only that**. Snapshots are a separate, on-demand path.
The app holds no media server, no muxer, and no video bytes of its own.

> Historical note: an earlier draft of this plan served **HLS from an in-app media server**, with a
> WebRTC preference in front and RTSP as an opt-in — muxing the SDK's fMP4 fragments in-process. All
> of that was removed. It cost memory the platform does not have (the app was killed on the memory
> limit when a stream started), and RTSP turned out to cover the cameras that matter without the app
> ever touching the video. This document describes what shipped; the old design is gone.

## What the old app manages today

```js
// com.eufylife.security — drivers/main-device.js
const isRTSPDevice = this.EufyDevice.hasProperty(PropertyName.DeviceRTSPStream);
if (!isRTSPDevice) {
    this.log('device doesnt support native RTSP. Disabling video until FFMPEG RTSP works');
    return;                       // ← no live video at all
}
const video = await this.homey.videos.createVideoRTSP();
video.registerVideoUrlListener(async () => ({ url }));
await this.setCameraVideo('main', 'Live', video);
```

Live video only works on cameras that expose eufy's own RTSP server, and only when the user has
turned it on in the eufy app. Snapshots come from piping a P2P stream through a bundled `ffmpeg` to
grab a single frame, written to a file on disk.

This app keeps the RTSP idea — it is the shortest path by far — but publishes on demand rather than
requiring the user to turn it on, and reads the device's own URL instead of assuming one.

## What the SDK provides

The `camera` capability binds a `MediaProvider`; its methods are the whole media story:

| Method | Returns | Needs `ffmpeg` |
| --- | --- | --- |
| `snapshotStored()` | latest validated push thumbnail | **no** — "no network, storage, P2P, live-media, or transcoding work" |
| `snapshotLive(opts)` | `{ jpeg, width, height }` from a short live burst | yes |
| `live(opts)` | `LiveStreamHandle` emitting Annex-B frames | no |
| `record(seconds)` | an mp4 Buffer (opens its own pull) | yes |
| `talkback(opts)` | `TalkbackHandle` | — |
| `rtsp()` | `publish()` / `withdraw()` — eufy's own RTSP server on the device | no |

The app uses `snapshotStored()`, `live()` and `rtsp()` — the three that need no binary. `snapshotLive()`
and `record()` are the SDK's ffmpeg paths and are **not** called from here (see below); `talkback()` is
left for later.

## Live video — eufy's own RTSP, published on demand

A eufy camera can serve plain RTSP on the local network — the station for a HomeBase-attached camera,
the camera itself when standalone. Homey's player pulls straight from it, so **the video never enters
this process**: no P2P session here, no muxer, no rolling window of 1080p frames in the app's heap.
That is the whole reason the memory problem the old design fought does not exist here.

```
station ──────────── RTSP ────────────► Homey player
```

Registered with `homey.videos.createVideoRTSP()` and a URL listener, on cameras that report the
publish switch and where the app can reach the station on the LAN. `lib/rtsp-video.ts` and
`lib/rtsp.ts` own it, and three things shape the design:

1. **It is a persistent setting, not a session.** The SDK is explicit: nothing observes consumer
   disconnects, so nothing withdraws — left on, the camera encodes continuously and flattens a battery.
   So the publication is wrapped in an on-demand model: asking for the URL publishes, and a minute with
   nobody asking withdraws (`DEFAULT_IDLE_MS`, self-resetting on Homey's ~20 s URL re-requests).

2. **One camera at a time per station.** Enabling a second silently withdraws the first. Publishing on
   demand rather than on connect is what stops four cameras on one HomeBase fighting — they take turns.

3. **The URL, and its credentials, come FROM the device — never imposed.** `dev.rtsp()` publishes but
   the app does not invent an address or a credential pair. It reads the URL the device itself reports
   (host, path, and the credentials it currently enforces, via the SDK's live P2P read provoked by the
   publish switch) and proves it with a real `DESCRIBE` before handing it to Homey. Nothing is served
   that the device has not answered on.

   **The app never sets credentials.** Doing so would regenerate the device's RTSP credentials and
   break anything else already consuming the stream — a NAS/NVR, the vendor app. This is adoption-only:
   read the device's own pair, use it, withdraw the publication when idle if the app was the one that
   turned it on. A publication the app found already on is left exactly as it is.

If the URL cannot be read or proved, the camera simply has **no live video** — there is no fallback
path. See `lib/rtsp-video.ts` and `docs/investigations/nas-test-stream.md`.

## Platforms

Homey's video API is documented on Homey Pro (2023–2026), Homey Pro mini and **Homey Cloud**. But RTSP
is a LAN path, and Homey Cloud runs the app in Athom's datacenter with no route to the customer's
station — so a **Cloud install has live snapshots but no live video**. `lib/platform.ts` isolates that
one difference; nothing else is gated by platform. (HomeBase-3-attached cameras also do not serve RTSP
on current firmware — a device limitation, documented in `docs/investigations/nas-test-stream.md`.)

### Which leg the LAN constraint is on — and why `createVideoRTSP()` is not incidental

"RTSP is a LAN path" constrains the **Homey → station** leg, not the **viewer → Homey** one. A Homey
Pro runs **go2rtc**, and that is what serves a stream to someone who is not on the home network: its
config listens for WebRTC on `:8555` across all interfaces, with STUN servers and `stun:8555`
candidates — a NAT-traversal setup, not a LAN one (`docs/investigations/go2rtc-frame.md` quotes it).

So the shape is: this app hands Homey a **LAN** RTSP URL; Homey registers it with go2rtc; go2rtc, which
is *inside the customer's home*, pulls that RTSP over the LAN and relays it out. **The viewer can be
anywhere.**

That is the whole reason to register through `createVideoRTSP()` rather than surface a URL for a client
to open itself. A URL handed to a client is only usable by a client on that LAN; a registration is
usable from anywhere, and the app does not have to build or operate the relay. **Anyone tempted to
"simplify" this into passing a URL around would be removing remote viewing without touching a line
that mentions it** — which is why it is written down here rather than left as an implementation detail.

Homey Cloud is unaffected by any of that, and for a reason worth being precise about: go2rtc runs on
the Homey Pro. A Cloud install has no box in the home at all, so there is nothing to run the relay and
nothing with a route to the station. The gate in `lib/camera-device.ts` stays correct.

> Grounded in Athom's go2rtc config plus their stated purpose for it, not in a remote session this
> repo has observed. If someone confirms remote playback of a eufy camera from off-LAN, that turns an
> inference into a measurement — and it is the kind of thing a user can answer in a minute.

## Snapshots — two images, one optional binary

`setCameraImage(id, title, image)` with an image from `homey.images.createImage()` is the Homey side.
Two images, as separate ids so a Flow can attach either:

**The Event image is free.** `camera().snapshotStored()` returns the latest validated push thumbnail
and does no network, storage, P2P, live-media or transcoding work — no `ffmpeg`, no stream, no battery
cost. It is the "last detection picture", and it is **refreshed the moment a detection fires** so the
tile keeps up (see `lib/camera-device.ts`).

**The Snapshot image is on demand.** Homey calls an image's producer whenever it draws the tile, so a
producer that captured live would open a P2P stream every time a dashboard rendered — on a battery
camera, repeatedly, for nobody. Instead the Snapshot image serves the last still taken, and a **Take a
snapshot** Flow card is what takes a new one. Until one is taken it falls back to the push thumbnail,
so the tile is never blank.

**Never a broken image.** Both images are wrapped in a last-good cache (`lib/last-good-image.ts`): a
render whose capture fails serves the last good JPEG, or an embedded "No image" placeholder when there
is none. Fresh payloads are sniffed as bounded JPEGs, so an error page returned instead of a throw
cannot poison the cache.

### The snapshot decodes in this process, and nothing else

| | Path | Spawns a binary |
| --- | --- | --- |
| Live video | eufy's own RTSP; Homey pulls from the station | **no** — the app is out of the media path |
| Event image | `snapshotStored()` → retained push thumbnail | **no** — it is already a JPEG |
| Snapshot image | a keyframe decoded in-process | **no** — see below |

**There is no `ffmpeg` in this app.** Not bundled, not downloaded, not found on `PATH`, not
configurable. An earlier version fetched the static build for the host's OS and architecture into
`/userdata/bin` and proved it with `-version`; that is gone, along with the RTSP frame-grab and the
SDK's `snapshotLive()` fallback that were its only consumers. A Homey Pro is measured refusing `execve` for a
byte-perfect static build landed in `/userdata` — the only writable directory an app has — and Homey
Cloud spawns nothing at all. A binary inside the app bundle reportedly does run on a Pro, so a working
shape exists; it means shipping one per architecture, and that is the trade being declined here rather
than a limit being reported. What the downloader actually bought was tens of megabytes per Homey for a
path that could not execute.

So the on-demand snapshot is one route with two decoders, chosen by what the stream says it is:

- **`camera().live()` → `lib/snapshot.ts`.** The SDK delivers Annex-B frames over P2P and the first
  decodable keyframe is decoded in this process. **H.265 → `lib/hevc.ts`** (`@hevcjs/core`, 261 KB of
  WASM, MIT) — this is the path that runs, because eufy's cameras stream H.265. **H.264 Baseline →
  Broadway** (~300 KB of asm.js), kept for any camera that does not. `jpeg-js` encodes either.

Both were measured **bit-exact** against `ffmpeg`'s own decode of the same access unit. The stream is a
SHARED consumer, so a snapshot taken while someone is watching costs nothing extra on the wire; on an
idle camera it is the call that opens the pull, which is why it closes promptly.

Broadway reports the **macroblock-aligned** size and does not crop, so the display window comes off the
stream's own parameter sets (the SDK's `codedGeometry`) — without it every 1080p snapshot shipped 8 rows
of encoder padding. The HEVC decoder applies its conformance window itself.

**The Snapshot image is offered only where the host can be shown to have room for it.** A capture must
open a live P2P stream to read the profile off the first keyframe, and on a memory-limited host that
open costs a ~24 MB glibc arena block permanently — charged whether the frame is then decoded or refused
(`investigations/malloc-arenas.md`). `headroomFor()` in `lib/memory.ts` checks the platform's stated
limit against that plus the decode peak (80 MB in total), at registration and again immediately before
the stream, and **fails closed**: a host that reports no limit and no usage gets no Snapshot image,
because room cannot be demonstrated and the cost is permanent. The decision is logged with its numbers.
It is necessary rather than sufficient — Athom's watchdog reads `mem.rss` in userspace and need not
appear as a cgroup limit at all.

**Memory is the real cost here, not code size.** One 1080p H.265 capture peaks around **+57 MB** of
heap-plus-external and returns to baseline on close: the decoder commits ~23 MB of WASM heap for a 1080p
picture, the decoded planes are ~3 MB, and an RGBA buffer plus `jpeg-js` were the rest. So the decoder is
built per capture and closed on every exit path, and `lib/snapshot.ts` bounds the encode at 1280 on the
long edge — a 1080p frame steps to 960×540, which cuts those last two stages to a quarter. On a host this
app has already been killed on, that bound is load-bearing rather than a quality preference. The capture
logs memory before and after. **None of this is measured on a Homey yet, and it is the first thing to
check on real hardware.**

**What is still refused.** H.264 Main and High have no Snapshot image. A wasm decoder covering them
exists and was rejected on cost — nothing on this fleet emits them, and it is heavier on every axis. Such
a camera still shows its last detection on the Event image, which needs no decoder at all. The numbers
are in [investigations/in-process-decoders.md](../investigations/in-process-decoders.md), and
`tools/probe-snapshot.ts` reports what each camera actually streams, per unit.

## Recording and audio

`record(seconds)` and `talkback()` both exist on the SDK, but stay out of v1:

- **Recording** opens its own pull rather than joining a shared source, so it costs a second concurrent
  stream on a camera that may already be streaming. A resource decision, not a feature one — and Homey
  has no first-party "save this clip" surface to hang it on.
- **Talkback** has no Homey surface to expose two-way audio through on a camera tile. The capability is
  there when one appears.

## Memory

The old design's ceiling — the app killed when a stream started — is gone **for live video**, by
construction: video is RTSP, so the app never holds a frame; there is no media server, no muxer, and no
fragment window in the heap.

The snapshot is the exception, and it has since been measured rather than reasoned about. A capture is
transient (one keyframe, then freed) and **coalesced** — concurrent requests for the same camera share
one capture rather than opening two streams — but transient is not free. It peaks at **~50 MB** while
it runs, against a measured idle of **118.9 MB** and a forced stop near 160. It does not fit on a Homey
Pro today, and `headroomFor()` refuses it there rather than risking the app.
`investigations/in-process-decoders.md` carries every figure and how it was taken.

`process.memoryUsage()` throws on Homey, so `lib/memory.ts` reads V8 directly, and `app.ts` logs a
high-water line when heap-plus-external climbs past its last high. A snapshot decode is the one thing
that moves it; a stable app prints a handful of lines at start-up and then goes quiet.

## The child process, and the two things it would unlock

A worker thread shares its parent's RSS, which is the number the watchdog kills on. **A child process
does not.** Whether the platform charges an app for its children is therefore the single largest open
variable in this document — larger than any decoder choice — and nothing in the SDK documentation
states it either way. `lib/child-probe.ts` measures it; until it has run on a Homey, everything below
is contingent.

An app **may** spawn a child: the vendor's own `com.eufylife.security` does, and `lib/child-probe.ts`
spawns `process.execPath` directly. What is unknown is only the accounting.

### If children are not charged

Two designs currently parked on memory grounds open at the same time.

**The snapshot fits.** The decode and encode move from a worker thread into a short-lived child, which
exits when the still comes back. The seam is already in the right place — `AsyncStillDecoder` in
`lib/hevc.ts` takes an access unit and answers a JPEG — so this is a swap behind an interface, not a
redesign: `postMessage` becomes IPC, and each capture pays a Node boot instead of an isolate. What
remains on the app's books is the live stream's arena block, not the ~50 MB peak.

**Live video gets a fallback where RTSP has none.** A HomeBase 3 refuses TCP 554 outright, so the
station-published RTSP this document builds on is permanently unavailable there
(`homey-eufy-app#5`). `camera().live()` is the only other source of frames, and it was declined
here because it puts video in the app's heap — which is exactly what a child avoids. A child holds the
P2P pull and re-serves it as RTSP on loopback; `createVideoRTSP()` is pointed at the child instead of
the station. Video enters the child's heap, and the app stays out of the media path, which is the
property this whole design rests on — reached a different way.

That second one is a real build, not a swap: it needs an RTSP server in the child, and it is
**unverified** that Homey's player accepts a loopback URL. The reason to think it might is in
[Which leg the LAN constraint is on](#which-leg-the-lan-constraint-is-on--and-why-createvideortsp-is-not-incidental):
the constraint is on the Homey→station leg, and here the "station" is a process on the Homey itself.

### Why this is not an argument for bundling `ffmpeg`

A child process makes `ffmpeg` *possible*. It does not make it *worth it*.

**Homey Cloud spawns nothing, ever, and this app declares `["local", "cloud"]`.** So neither `ffmpeg`
nor a child process can serve Cloud, and the in-process WASM decoder has to exist regardless. Bundling
`ffmpeg` would add a second implementation, one static binary per architecture, for a picture
`lib/hevc.ts` already produces bit-exactly — and it is the same child either way, so it buys no memory
the existing decoder in a child would not. The one thing it would add is codec coverage that
`supportedBy()` refuses today (H.264 Main/High, AV1), which this fleet does not stream.

**So: if children are free, put the decoder we already have in one.** Do not ship a transcoder.

### The `/userdata` question, recorded

The measurement behind "no `ffmpeg` here" is narrow: a Homey Pro refused `execve` for a static build
**downloaded into the runtime `/userdata`**, which is consistent with that volume being mounted
`noexec`. A binary shipped **inside the app bundle** lands somewhere else entirely, and is reported to
run. The two paths are not the same directory and the second was never tested here.

That distinction is worth having on the record, but it is not on the critical path: the section above
declines `ffmpeg` on grounds that hold whether or not the bundle is executable. What the child probe
already proves incidentally, by spawning `process.execPath`, is the part that matters — that an
executable reachable from an app can in fact be run.