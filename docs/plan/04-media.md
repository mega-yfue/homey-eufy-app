# 4 · Media

This is where the new app is most obviously better than the old one, and where the remaining
unsolved problem lives.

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

Live video only works on cameras that expose eufy's **own** RTSP server, and only when the user has
turned it on in the eufy app. Every battery camera — most of the range — gets nothing. Snapshots come
from piping a P2P stream through a bundled `ffmpeg` to grab a single frame, written to a file on disk.

## What the SDK changes

The `camera` capability binds a `MediaProvider`, and its methods are the whole media story:

| Method | Returns | Needs `ffmpeg` |
| --- | --- | --- |
| `snapshotStored()` | latest validated push thumbnail | **no** — "no network, storage, P2P, live-media, or transcoding work" |
| `snapshotLive(opts)` | `{ jpeg, width, height }` from a short live burst | yes |
| `live(opts)` | `LiveStreamHandle` emitting Annex-B frames | no |
| `openReadable(opts)` | a `node:stream` Readable of Annex-B | no |
| `recordFragments(opts)` | `FragmentRecordingHandle` — an init segment then keyframe-bounded **fMP4/CMAF** fragments | no |
| `record(seconds)` | an mp4 Buffer (opens its **own** pull) | yes |
| `talkback(opts)` | `TalkbackHandle` | — |

Several cameras behind one station stream simultaneously; each handle receives only the frames tagged
for its camera, and every egress except `record()` joins one **shared pull**. Battery and solar
cameras get a power budget with `SharedSourceHints`; wired cameras stream unbounded.

That removes the RTSP precondition entirely. Every camera the SDK can open can have live video.

## Both platforms, and what is actually unknown

Homey's video API — `homey.videos.createVideo*` plus `Device#setCameraVideo` — is documented as
available on Homey Pro (2023–2026) and Homey Pro mini since v12.7.0, **and on Homey Cloud**. Live
video is therefore not a Pro-only feature, and the app does not gate it.

An earlier draft of this plan did, reasoning that Homey Cloud runs the app in Athom's datacenter and
so could not host the HLS endpoint or be reached at it. That was an inference about the platform, not
a documented limit, and it was wrong — worth recording because the gate it produced would have
silently withheld the headline feature from every Cloud user.

Two things are genuinely unverified, and neither is "does Cloud support video":

1. **How the endpoint is addressed on Cloud.** On Pro the URL is built from
   `homey.cloud.getLocalAddress()`. On Cloud there is no LAN address, and the fetch happens inside the
   same sandbox, so loopback is the plausible answer. `lib/platform.ts` isolates that choice.
2. **Whether eufy's P2P traverses from a datacenter.** It uses eufy's own lookup and relay servers, so
   it may well — that is how the phone app streams remotely — but a multi-tenant sandbox may restrict
   outbound UDP. If it does not traverse, more of the camera surface degrades on Cloud than media
   alone, and that is a finding to make on a real install rather than a guess to encode here.

Separately, Homey re-serves any registered video as WebRTC through its own proxy — listed for Homey
Pro (2023–2026), Homey Pro mini and Homey Self-Hosted Server from v12.12.0 — which is what puts the
stream in the Web App and outside the local network.

## Live video — the design

Homey's `ManagerVideos` offers `createVideoHLS()`, `createVideoRTSP()`, `createVideoDASH()` and
`createVideoRTMP()`. Each takes a URL listener; the app registers the resulting video on the device
with `setCameraVideo(id, title, video)`. **HLS is the right one here** because the SDK already emits
fMP4/CMAF — the exact container HLS wants — so there is no transcode and no native dependency between
the camera and Homey.

```
SDK  ── fMP4/CMAF ──►  lib/media-server.js  ── HLS ──►  Homey  ── WebRTC ──►  app / Web App / away
                       (one HTTP server,                (built-in
                        all cameras)                     proxy, ≥12.12.0)
```

```js
const video = await this.homey.videos.createVideoHLS();
video.registerVideoUrlListener(async () => ({
  url: `http://${await this.homey.cloud.getLocalAddress()}:${PORT}/live/${sn}/index.m3u8`,
}));
await this.setCameraVideo('main', 'Live', video);
```

Three consequences worth stating plainly:

1. **It works away from home.** Homey Pro (2023–2026), Homey Pro mini and Homey Self-Hosted Server
   ≥12.12.0 automatically re-serve any registered video as WebRTC through Homey's own proxy — so the
   stream shows up in the Homey Web App and outside the local network without the app doing anything.
2. **A starting camera is held, not refused.** A eufy camera takes five to twenty-five seconds to
   deliver its first fragment — it wakes, negotiates P2P, and reaches a keyframe. Answering
   `503 + Retry-After` through that window looked correct and lost every stream: Homey's player
   stopped asking before the camera was ready, once by 0.4 seconds, and the session then streamed to
   nobody until the idle sweep closed it. No video, no error. The playlist request is now HELD until
   the window has something, which is what an HLS origin does for a stream that is starting.
3. **Fetching the URL is what starts the camera.** The bridge makes this explicit and it is the right
   model: no "is streaming" flag to drift out of sync. The playlist request opens the P2P session; an
   idle timeout with no segment requests tears it down. Port the bridge's `stream-idle` logic rather
   than re-deriving it.
4. **One server, not one per device.** A single HTTP listener in `app.js`, routed by serial. Homey Pro
   is memory-constrained and a listener per camera is the kind of thing that shows up as an app
   restart three weeks later.

### What the SDK says about choosing, and why both paths stay

`eufy-sdk/docs/rtsp.md` is explicit, and it settles a question this app got wrong for a while:

| You want | Use |
| --- | --- |
| Frames in your own process | live media |
| **Several cameras at once** | **live media** |
| **A battery camera, occasionally** | **live media** |
| A recorder (NAS/NVR) to pull the stream | RTSP |
| Continuous recording of a wired camera | RTSP |

> Live media is the general answer. RTSP earns its place when the consumer is an existing recorder
> that speaks RTSP and you would rather not proxy frames through your own application.

Two hard constraints behind that, both of which a Homey hits immediately:

- **One camera at a time per HomeBase.** Publishing a second silently stops the first. So "RTSP for
  everything" on a HomeBase means at most one camera has live video at any moment, and opening
  another kills the first — with nothing in the UI to explain it.
- **It drains a battery camera**, because a published stream encodes continuously. The SDK's own
  instruction is to check `has("battery")`, leave it off by default, and make the caller own
  `withdraw()`.

So RTSP cannot be the general answer here, and the memory cost of the HLS path has to be solved
rather than side-stepped. Both paths stay, RTSP is preferred where it is genuinely free (a
mains-powered camera whose endpoint has been proved), and an app setting lets an owner who cares more
about the memory ceiling than about coverage take RTSP only.

### RTSP is preferred where it is proved, HLS is the general path

An earlier draft had this the other way round — HLS everywhere, `createVideoRTSP()` as an opt-in
setting. That is wrong for the same reason the old app was right to use RTSP: when a camera has eufy's
own RTSP server, it is a **strictly shorter path**. Homey's player pulls from the station directly, so
no video enters this process at all — no P2P session here, no muxer, no rolling window of 1080p
fragments resident on a Homey that has already hit its memory limit twice.

```
RTSP:  station ──────────── RTSP ────────────► Homey ── WebRTC ──► app / away
HLS:   station ── P2P ──► this app ── HLS ──► Homey ── WebRTC ──► app / away
                          (muxer + window, in our heap)
```

So: **RTSP where the camera reports the publish switch (param 1145) and there is a LAN to reach the
station on; HLS everywhere else.** HLS is not a lesser path — it is what makes live video work on a
battery camera with no RTSP server, and on Homey Cloud, which is the headline feature the old app
lacked. It stays.

Three things the RTSP path has to handle, all in `lib/rtsp-video.ts`:

1. **It is a persistent setting, not a session.** The SDK says so plainly: nothing observes consumer
   disconnects, so nothing withdraws. Left on, the camera encodes continuously. So the publication is
   wrapped in the same model the HLS path uses — asking for the URL publishes, and five minutes with
   nobody asking withdraws.
2. **One camera at a time per station.** Enabling a second silently withdraws the first. Publishing
   on demand rather than on connect is what stops four cameras on one HomeBase fighting: they take
   turns instead.
3. **The URL is not reported.** `dev.rtsp()` publishes but does not say where. The host comes from
   `freshestLanIp()` on the station's record; the path is a candidate list, and every candidate is
   confirmed with a real `DESCRIBE` against the real device before it is used. Nothing is handed to
   Homey that the device has not answered on. The proper fix is a device-reported URL —
   `docs/investigations/nas-test-stream.md`.

Authentication is requested with `requireAuth(user, pass, 'basic')` using per-device credentials
minted into the device store — Basic rather than the vendor app's Digest default, because the
credentials reach Homey inside the URL and nothing else, and URL credentials are what an RTSP client
authenticates with using Basic. Digest costs a challenge round-trip the player may not answer, and
the failure mode is a tile that never loads.

Basic base64-encodes the password on every request rather than hashing it, so it is readable by
anyone on the LAN segment — for a per-device credential to a plain-RTSP stream that same watcher
could read anyway. Enforcement is topology-dependent in either scheme: a HomeBase-attached endpoint
has been observed storing credentials and still answering an unauthenticated `DESCRIBE`, so this is a
request rather than a guarantee, and it is worth a `DESCRIBE` on real hardware to see which it is.

## Snapshots — two images, one optional binary

`setCameraImage(id, title, image)` with an image from `homey.images.createImage()` is the Homey side.
The earlier draft treated the JPEG source as an open problem. It is not:

**The Event image is free.** `camera().snapshotStored()` returns the latest validated push thumbnail
and is documented as performing no network, storage, P2P, live-media or transcoding work. No
`ffmpeg`, no stream, no battery cost. It is exactly the "last detection picture" the old app showed,
and it is the default image on every camera.

**The on-demand Snapshot is the only thing in the app that needs `ffmpeg`**, and it is fetched, not
bundled. `EufyMegaOptions.ffmpegPath` exists for precisely this case — an absolute path "resolved
without any `PATH` lookup, so those paths work on a host that has no system ffmpeg at all". The SDK
declines to touch `process.env.PATH` and names this as the supported way to point at a host-managed
build.

The old app bundles `bin/ffmpeg-arm64` (59 MB) and `bin/ffmpeg-arm32` (29 MB) for the two Homey Pro
generations, plus `mediamtx` (43 MB) for RTSP. This app needs none of that:

- **`mediamtx` is gone.** `recordFragments()` gives CMAF straight from the SDK's own muxer, so there
  is no RTSP server to run.
- **The two Homey Pro binaries ARE bundled**, byte-for-byte the ones `com.eufylife.security` ships:
  `bin/ffmpeg-arm64` (59 MB, HP23) and `bin/ffmpeg-arm32` (29 MB, HP19). Not a first choice — a
  measured conclusion. A fetched build lands byte-perfect in `/userdata` and `execve` answers ENOENT,
  while the old app has run these from its own `bin/` for years, so what fails is executing from
  `/userdata`, not ffmpeg. Homey Pro is two known SKUs; two files cover it exactly and predict
  nothing.

`lib/ffmpeg.ts` resolves in order: a path the user set, **the shipped build for this architecture**,
a build downloaded earlier, then a system `ffmpeg`. Each candidate is proved by running `-version`,
because the failure that bites is not "missing" but "present and not runnable here". A host that
ships a build never downloads another — same architecture, same outcome.

Two consequences worth stating, because both are deliberate:

- **Nothing is fetched until a camera actually needs it.** Snapshots are decoded in-process by
  default, so most Homeys never download anything; the first camera whose stream Broadway refuses is
  what makes a binary worth 30 MB of someone's connection, and it asks for one then.
- **A download takes effect at the next app start.** `EufyMega` copies `ffmpegPath` into its command
  router when the client is BUILT, so a binary that lands afterwards cannot reach it. Blocking
  sign-in on a 30 MB download to avoid that would be the worse trade — it would delay every device,
  on the one run where the user is also entering a password and a 2FA code.
- **Neither decoder means no Snapshot image**, not a Snapshot image that errors. The camera tiles
  install it where the SDK bound `live` (the in-process decoder might serve) or where it bound
  `snapshotLive` *and* the app holds a proved ffmpeg path. Homey Cloud can still reach the first of
  those; nothing is probed or downloaded there.

Both images belong on the device, as the old app already had them: an **Event** image (pushed,
`snapshotStored()`) and a **Snapshot** image, as separate image ids so a Flow can attach either.

**Neither image producer opens a camera.** Homey calls a producer whenever it renders the tile, so a
Snapshot producer that captured live would open a P2P stream every time a dashboard drew the camera —
on a battery camera, repeatedly, for nobody. Instead the Snapshot image serves the last still taken,
and a **Take a snapshot** Flow card is what takes a new one. That is the line the old app draws too:
`action_CMD_SNAPSHOT` → `onCapability_START_LIVESTREAM('snapshot')`, triggered by the user, never
pulled. Until one has been taken the image falls back to the push thumbnail, so the tile is never
blank. The media server's `?fresh=1` still captures, because that is someone deliberately asking. `ffmpegLogLevel` forwards ffmpeg's stderr to the SDK logger when a decode
misbehaves.

### What actually needs ffmpeg

| | Path | ffmpeg |
| --- | --- | --- |
| Live video | `recordFragments()` → `Fmp4Muxer` → HLS | **no** — the SDK's muxer is dependency-free |
| Event image | `snapshotStored()` → retained push thumbnail | **no** — it is already a JPEG |
| Snapshot image | `snapshotLive()` → Annex-B keyframe → mjpeg | **yes** — it is a video decode |

One of the three, and the one that degrades most gracefully: a camera with no Snapshot image still
shows its last detection. The gap that leaves is a freshly paired camera on a Homey with no ffmpeg,
which has no image at all until its first detection pushes a thumbnail.

### Could the fMP4 muxer do it instead?

No, and the reason is the same one that makes streaming free. `Fmp4Muxer` is a **container writer**:
it takes H.264/H.265 NAL units the camera already encoded and wraps them in MP4 boxes. It holds
`width`/`height`, but only parsed out of the SPS to fill the MP4 header — it never touches a pixel.
Bytes in are compressed video; bytes out are the same compressed video with headers around it. Hand
Homey an `.mp4` where it wants a JPEG and you get a broken-image icon.

A JPEG out of a keyframe is a **decode**: NAL parsing, exp-Golomb, entropy decode, intra prediction,
inverse transform, deblocking, then YUV→RGB→JPEG. Three ways to avoid shipping ffmpeg for it:

1. **Let the camera encode it.** Two routes exist in the SDK already. `PTZ_PRESET_PIC` (6097) tells a
   PTZ camera to capture its current frame as a preset thumbnail, and `preset().image(id)` fetches it
   back as base64 JPEG — genuine camera-side encoding, no decode anywhere. But it is PTZ-only, it
   **writes into a preset slot** and so clobbers a saved position, the base64-JPEG encoding is
   *"JS-grounded, not yet wire-captured"*, and the result is a thumbnail sized for the app's preset
   list. `CMD_DATABASE_IMAGE` (1308) — `P2PSession.requestImage(filePath)` — fetches a stored **event**
   image from the HomeBase as plain JPEG, but it is not a live still, it is not surfaced through
   `MediaProvider`, and the SDK marks it *"needs live-device validation"*. Neither is shippable today.

2. **An in-process decoder plus a pure-JS JPEG encode — built, and tried first.** Cheaper than it
   sounds: **`jpeg-js` was already an SDK runtime dependency** (the v2 push-thumbnail decoder uses
   it — pure JS, zero transitive deps), so the encode half cost nothing. `lib/snapshot.ts` pairs it
   with **Broadway**, an emscripten build of Android's H.264 decoder: ~300 KB of asm.js, one artifact
   for every architecture, running wherever Node runs — both Homey Pro generations, a self-hosted
   server, and Homey Cloud, where a spawned binary never will.

   Measured on the reference keyframe in `test/fixtures/`: ~45 ms to construct, ~280 ms for the first
   decode (asm.js warm-up) then 2–4 ms, ~6 ms for the colour conversion, ~70 ms for the JPEG. Around
   400 ms cold, 80 ms warm, for 560×304.

   **Broadway decodes Baseline only, and that is the whole risk.** It does not fail cleanly on a
   Main/High stream — it produces a picture that is subtly or wildly wrong. So nothing reaches it
   until `lib/video-profile.ts` has read the profile out of the stream's own parameter sets:

   | Keyframe says | What happens |
   | --- | --- |
   | H.264 Baseline, CAVLC | decoded in-process; no binary, no download, works on Homey Cloud |
   | H.264 Main/High, or CABAC | refused by name, and the camera falls back to `ffmpeg` |
   | H.265 | refused the same way |

   Which eufy's cameras encode is still unmeasured — the SDK parses parameter sets only to re-prepend
   them, and the SPS bytes in its tests are synthetic stubs. It no longer has to be measured up front:
   the first snapshot on each camera finds out and logs which decoder served it.

   **`tools/probe-snapshot.ts` answers it in one command, without installing anything on a Homey.**
   It runs the same `lib/snapshot.ts` the app runs, so a picture there means a picture here, and prints
   one line per camera — what it encodes, whether the decode worked, and how long it took. `--save DIR`
   writes the JPEGs, which is the only way to tell a correct decode from a plausible-looking wrong one;
   nothing is written without it, because these are pictures of someone's home.

   If it turns out every camera is High/CABAC, Broadway earns nothing and the next step is an
   openh264-class WASM decoder (~1–3 MB) behind the same gate. If some are Baseline, those cameras
   need no binary at all.

3. **Keep the fetched binary** as the fallback, which is what the camera tiles do.

### Measured on hardware: Broadway is out, and so is ffmpeg.wasm

Two cameras on a real account both report **H.264 High, CABAC**. Broadway is Baseline-only, so it
refuses them by name and hands over — which is the gate working, and also the end of the in-process
route for those cameras. The `ffmpeg` fallback then downloads a byte-perfect 49,935 KB statically
linked aarch64 build and cannot execute it: `access(X_OK)` passes, `execve` answers `ENOENT`. The old
app runs the same kind of binary from its own `bin/` directory, so what does not work is executing
from `/userdata`, not ffmpeg itself.

`ffmpeg.wasm` was the obvious escape — one artifact, no exec, works on Homey Cloud — and it does not
survive contact:

| | |
| --- | --- |
| `@ffmpeg/core` 0.12 | compiled browser/worker-only (`ENVIRONMENT_IS_NODE=false`, XHR, `FileReaderSync`). **Cannot run in Node at all.** |
| `@ffmpeg/core` 0.11 | the last Node-capable release. Instantiates in ~100 ms — and takes RSS from 42 MB to **116 MB**, before decoding a single frame. |

That +74 MB is resident, in-process, and emscripten never returns it. On an app already being killed
for memory it makes things worse, not better. Nothing smaller covers High/CABAC either: `tinyh264`
and Broadway are the same baseline-only lineage, and there is no maintained openh264 or libde265 on
npm.

### The way out, if someone captures it: ask the camera

Every route above decodes video on the host, which is why every route is expensive. The camera does
not have that problem — it already has a JPEG encoder in it, and the SDK can already prove it:
`PTZ_PRESET_PIC` (6097) makes a pan-tilt camera capture its CURRENT frame as a preset thumbnail, and
`preset().image(id)` fetches it back as base64 JPEG. Camera-side encode, no decoder anywhere. It is
unusable as the snapshot path only because it is PTZ-only, clobbers a saved preset slot, and its
encoding is documented as *"JS-grounded, not yet wire-captured"*.

But it establishes the principle, and the vendor's own command table has the general form of it:

```
CMD_RECORD_IMG: 1021    CMD_RECORD_IMG_STOP: 1022    CMD_DOWNLOAD_VIDEO: 1024
CMD_RECORD_VIEW: 1025   CMD_DELLETE_RECORD: 1027     CMD_SNAPSHOT: 1028
```

**`CMD_SNAPSHOT` (1028) has never been sent by this SDK** — it is one of 413 catalogued commands out
of 513 that exist only as a decompiled constant, so the ID is real and the frame shape is not. Its
neighbours are the SD-card recording block, so it may well write a still to storage rather than reply
with one — in which case `CMD_DATABASE_IMAGE` (1308), which the SDK already implements and which
returns plain JPEG, is the second half.

That is the only route that needs no decoder on ANY platform: Homey Pro of either generation, a
self-hosted server on hardware nobody can predict, and Homey Cloud. It costs one capture of the
vendor's app taking a snapshot, in `eufy-sdk`, and nothing in this repo.

**Written up as a brief anyone can pick up:**
[investigations/cmd-snapshot.md](../investigations/cmd-snapshot.md) — what is known, the two
hypotheses, the third possibility that would close it, how to capture it, and the escape hatches
(`routeControlRaw`, `p2pQuery`) for probing before committing to a capture.

**The distinction that decides it meanwhile: a native binary costs DISK, a wasm one costs RAM.** ffmpeg spawned
as a separate process does its 60 MB of work in its own address space and exits; the app never carries
it. The wasm build carries it forever, in the one budget that is already exhausted. Which points back
at what the old app does — bundle the binary in the app directory, where it is executable.

And "make sure every device has ffmpeg" is not the problem it first looks like, because the platforms
divide cleanly by who controls the machine:

| | How a snapshot gets decoded |
| --- | --- |
| Homey Pro 2019 / 2023 | two known SKUs, two bundled binaries — nothing to predict |
| Self-hosted, any hardware | the system `ffmpeg` on `PATH`, which `FfmpegResolver` already tries, plus the settings override. This is the platform where the user owns the box and `apt install ffmpeg` is one line — the easy case, not the hard one |
| Homey Cloud | no exec, ever. Event image only, unless 1028 lands |

The unpredictable-hardware case is the one that needs no bundle at all.

**How does the eufy phone app do it, then?** It decodes too — it just gets the decoder free. Android
hands a keyframe to `MediaCodec` and iOS to VideoToolbox, both backed by hardware in the SoC, and the
platform encodes the JPEG on the way back out. Nothing is bundled because the codec is in the OS.
Node has no equivalent: there is no WebCodecs in Node 22, so a Homey app has to bring its own —
which is exactly the choice above.

## Recording and audio

`record(seconds)` and `talkback()` both exist on `beta-0.1.0`, so neither is blocked by the SDK — but
both stay out of v1:

- **Recording** opens its *own* pull rather than joining the shared source, so it costs a second
  concurrent stream on a camera that is already streaming. On Homey Pro that is a resource decision,
  not a feature decision, and it wants the concurrency work below to land first. `recordFragments()`
  is the shared-consumer alternative and is what the HLS path already uses.
- **Talkback** has no Homey surface to expose it through. The capability is there when one appears.

## The memory ceiling

Both this app and `com.eufylife.security` have been killed by Homey's memory limit when a stream
starts. Two independent implementations — one piping P2P through a bundled `ffmpeg` and `mediamtx`,
one muxing CMAF in-process — hitting the same wall says the wall is the platform, not either app's
bookkeeping.

What is actually RETAINED here is small. A 1080p camera at ~2 Mbps gives ~500 KB per two-second
fragment, and the window holds three: about 1.5 MB per camera, capped at two cameras. That is not
what kills an app.

What is large is the ALLOCATION RATE. Every P2P frame becomes a Buffer, tens of times a second, and
the muxer accumulates a fragment's worth before concatenating. Node pools those and the allocator
does not hand pages back to the OS promptly, so RSS climbs and stays climbed — and Homey's watchdog
reads RSS, not live heap. A leak and a high allocation rate look identical from outside the process,
and they need opposite fixes.

So the media server logs RSS on `opened` and on `closed`. Those two lines separate the cases:

- **RSS returns after `closed`** → churn. The answer is to hold and allocate less: fewer fragments,
  shorter fragments, fewer concurrent sessions. Nothing to hunt.
- **RSS stays up after `closed`** → retention, and there is a specific object still reachable.

Everything else — the high-water line in `app.ts`, the idle sweep, the session cap — supports that
one measurement. Guessing between the two costs days; the two lines settle it.

### One retention bug, found from the symptom

"Opening and closing several streams in a row also crashed" is not what churn looks like — churn does
not care how many times you did it. It is what an orphan per cycle looks like, and there was one.

A session is registered in the map BEFORE `source.open()` is awaited, so that a concurrent request
cannot open the same camera twice. Until the closer comes back, though, `Session.close` is a
placeholder that tears nothing down — and `open` starts draining the camera before it resolves. A
P2P session that never connects therefore calls `onError` → `stop` against the placeholder, and the
real closer lands a tick later on a session already removed from the map. Nobody ever calls it. The
`FragmentRecording` stays attached to the shared live source, muxing frames into a window no request
will ever read, for as long as the app runs — and the next open leaves another one.

`stop` now marks the session before it awaits anything, and `openOrTouch` checks that mark the moment
it has a real closer: if the session went away while it was opening, it releases the camera there and
then. Two tests pin it — one reproducing the stopped-while-opening race, one cycling five
open/closes and asserting every camera opened was released.

## Resource budget

Homey Pro is not a server. Enforce this from the first camera, not after the first bug report:

- A hard cap on concurrent live sessions, exposed as an app setting with a conservative default.
- The SDK's power budget honoured via `SharedSourceHints` for battery and solar cameras — never hold a
  battery camera open because a Homey dashboard tab was left in the background. `p2pIdleMs` (default
  5 min) and `prewarmMs` (default 28 s) are the SDK-side knobs; both are worth exposing as app
  settings.
- `prewarmEvents` defaults to `doorbellPress`, `personDetected`, `petDetection`, `packageDelivered` —
  deliberately **not** raw `motion`, which a battery camera sees constantly. Leave that default alone
  unless a user has only wired cameras.
- Idle teardown measured from the last segment request, not from a timer started at open.
- Snapshot requests for the same camera coalesced, not queued — the old app tracked snapshot tasks in
  a map for exactly this reason.
