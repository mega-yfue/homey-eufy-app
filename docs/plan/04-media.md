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

The app uses `snapshotStored()`, `snapshotLive()`, `live()` and `rtsp()`. `record()` and `talkback()`
are left for later (see below).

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

### What actually needs ffmpeg

| | Path | ffmpeg |
| --- | --- | --- |
| Live video | eufy's own RTSP; Homey pulls from the station | **no** — the app is out of the media path |
| Event image | `snapshotStored()` → retained push thumbnail | **no** — it is already a JPEG |
| Snapshot image | a keyframe decoded to JPEG | **sometimes** — see below |

An on-demand snapshot is a video **decode**, and the app takes whichever route is cheapest:

- **ffmpeg off the RTSP stream** where the camera is already publishing for the live tile — one ffmpeg
  connection, no extra P2P session, and ffmpeg reads every profile.
- **The in-process Broadway decoder** otherwise — ~300 KB of asm.js that runs wherever Node runs,
  including Homey Cloud where a spawned binary never will. It handles **H.264 Baseline only** and
  refuses anything else by name (via `lib/video-profile.ts`); `jpeg-js` does the encode half. Measured
  against reference decodes, it is **bit-exact** on Baseline and answers **no picture** for Main, High
  and H.265 — so the profile gate is what makes a refusal happen on the first keyframe and by name,
  not what stands between the camera and a wrong image. It reports the **macroblock-aligned** size and
  does not crop, so the display window comes off the stream's parameter sets (the SDK's
  `codedGeometry`) and is applied here — without it every 1080p snapshot ships 8 rows of encoder
  padding. See [investigations/in-process-decoders.md](../investigations/in-process-decoders.md).
- **The ffmpeg fetched for this host** (`lib/ffmpeg.ts`) — one static build per OS and architecture,
  downloaded into `/userdata/bin` and proved with `-version` — for streams Broadway refuses.

**The app fetches the ffmpeg for its own OS and architecture; there is no other source.** When the
downloaded build is not there, `lib/ffmpeg.ts` picks the static build published for
`os.platform()`/`os.arch()` from a pinned `eugeneware/ffmpeg-static` release, streams it gunzipped
into `/userdata/bin/ffmpeg-<platform>-<arch>` through a `.part` file, marks it `0755`, and proves it
with `-version` before answering the path. No user-set path and no `PATH` lookup: one pinned build per
host is predictable, and `/userdata` survives app updates, so this is once per host, not once per
release. The fetch runs in the background from `onInit`: the RTSP frame-grab reads `ffmpegPath` per
call and uses it at once, while the SDK copies the path into its command router at client
construction, so `snapshotLive()` sees it from the next start.

**A Homey Pro that will not exec is measured, not assumed** — `execve` answers `ENOENT` even for a
byte-perfect static build, and for Node spawning its own `process.execPath`. The download is still
made once there (it is the only way to prove it), and the file is kept: a full-size build already on
disk is never fetched again, so nothing but the file itself has to remember that this host refused it.
On such a host the in-process decoder is the only one that exists; a camera whose stream Broadway
refuses has no Snapshot image — it still shows its last detection on the Event image. That is stated,
not worked around. Homey Cloud probes and fetches nothing.

### The clean way out, if someone captures it: ask the camera

Every decode above runs on the host, which is why each is expensive; the camera already has a JPEG
encoder. Two SDK routes hint at it — `PTZ_PRESET_PIC` (6097) captures a PTZ camera's current frame as
a preset thumbnail (`preset().image(id)` fetches it as base64 JPEG), and `CMD_DATABASE_IMAGE` (1308)
fetches a stored event image as plain JPEG — but neither is a shippable live-still path today.
`CMD_SNAPSHOT` (1028) would be the general answer and has never been sent by this SDK. Written up for
anyone to pick up: [investigations/cmd-snapshot.md](../investigations/cmd-snapshot.md).

## Recording and audio

`record(seconds)` and `talkback()` both exist on the SDK, but stay out of v1:

- **Recording** opens its own pull rather than joining a shared source, so it costs a second concurrent
  stream on a camera that may already be streaming. A resource decision, not a feature one — and Homey
  has no first-party "save this clip" surface to hang it on.
- **Talkback** has no Homey surface to expose two-way audio through on a camera tile. The capability is
  there when one appears.

## Memory

The old design's memory ceiling — the app killed when a stream started — is **gone by construction**.
Live video is RTSP, so the app never holds a frame; there is no media server, no muxer, and no fragment
window in the heap. The only in-process media is a snapshot decode, which is transient (one keyframe,
then freed) and **coalesced** — concurrent requests for the same camera share one capture rather than
opening two streams.

`process.memoryUsage()` throws on Homey, so `lib/memory.ts` reads V8 directly, and `app.ts` logs a
high-water line when heap-plus-external climbs past its last high. A snapshot decode is the one thing
that moves it; a stable app prints a handful of lines at start-up and then goes quiet.
