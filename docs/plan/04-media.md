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

`eufy-sdk` produces live media itself: raw frames, a Node `Readable`, or **fragmented MP4 (CMAF) muxed
with zero native dependencies**, with one shared pull per camera fanned out to every consumer and
keyframe-priming for late joiners. Battery and solar cameras get a stream budget with extend and
auto-stop; wired cameras stream unbounded.

That removes the RTSP precondition entirely. Every camera the SDK can open can have live video in
Homey.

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
2. **Fetching the URL is what starts the camera.** The bridge makes this explicit and it is the right
   model: no "is streaming" flag to drift out of sync. The playlist request opens the P2P session; an
   idle timeout with no segment requests tears it down. Port the bridge's `stream-idle` logic rather
   than re-deriving it.
3. **One server, not one per device.** A single HTTP listener in `app.js`, routed by serial. Homey Pro
   is memory-constrained and a listener per camera is the kind of thing that shows up as an app
   restart three weeks later.

Keep `createVideoRTSP()` as a per-device **setting** for cameras that do expose native RTSP — it is a
shorter path when it is available, and the old app's users already have it enabled.

## Snapshots — the open problem

`setCameraImage(id, title, image)` with an image from `homey.images.createImage()` is the Homey side,
and it is settled. The question is where the JPEG comes from.

The SDK's snapshot path is one of the three that need `ffmpeg`, and **Homey apps have no system
`ffmpeg`**. Three options:

| Option | Cost | Verdict |
| --- | --- | --- |
| **A.** SDK grows a dependency-free keyframe → JPEG path | SDK work; a baseline JPEG encoder over a decoded keyframe is not trivial but is bounded, and it benefits every host without `ffmpeg` | **Recommended.** Filed as an SDK issue, written consumer-agnostically. |
| **B.** Bundle a static `ffmpeg` binary in the app | ~30 MB per architecture in the app bundle; proven — the old app's `lib/helpers/ffmpeg-binary.helper.js` does exactly this | Acceptable **fallback** if A slips. Cheap to adopt because the code already exists. |
| **C.** Use the cloud event thumbnail instead | Free, and already what the "event image" is | Not a substitute — it is the *last event's* picture, not a snapshot on demand. Useful **alongside** either A or B, never instead. |

Ship **C plus B** if A is not ready when Phase 3 starts; swap B out for A when it lands. The device
surface does not change either way.

Both images belong on the device, as the old app already had them: an **Event** image (the last
detection picture, pushed) and a **Snapshot** image (fetched on demand). Keep both, and keep them as
separate image ids so a Flow can attach either.

## Recording and audio

Out of scope for v1, and say so. The SDK exposes one-shot mp4 recording (an `ffmpeg` path, so it
inherits B1's problem) and there is no Homey surface for two-way talk. Revisit once the snapshot
question is settled — the answer there decides the recording answer too.

## Resource budget

Homey Pro is not a server. Enforce this from the first camera, not after the first bug report:

- A hard cap on concurrent live sessions, exposed as an app setting with a conservative default.
- The SDK's stream budget honoured for battery and solar cameras — never hold a battery camera open
  because a Homey dashboard tab was left in the background.
- Idle teardown measured from the last segment request, not from a timer started at open.
- Snapshot requests for the same camera coalesced, not queued — the old app tracked snapshot tasks in
  a map for exactly this reason.
