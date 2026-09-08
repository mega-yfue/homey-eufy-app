# Homey runs go2rtc. Can an app ask it for a still?

**Status:** **unmeasured, and cheap to measure.** A probe exists (`lib/go2rtc.ts`, off unless the
`go2rtcProbe` app setting is set) and has never been run on real hardware. Everything below is either
cited or explicitly marked as unknown.

**Where the work would land:** this repo. Nothing in the SDK is involved — this is a Homey-side path.

## What is known, and how

A Homey Pro runs **go2rtc** to serve web camera playback. The evidence is a user report on Homey's
Slack against firmware 13.5.1-rc.3: web playback failed while mobile kept working, and stream
registration answered

```
Failed to register stream: Bad Request:
open /run/go2rtc/go2rtc.yaml: permission denied
```

with SSH showing the go2rtc process at UID/GID 2001 and `/run/go2rtc/go2rtc.yaml` owned by `0:0`.
Changing the file's owner to 2001 restored playback immediately, with no restart and no app change.

So: go2rtc runs on the device, as its own uid, configured from a file in `/run`.

**go2rtc exposes a still-frame endpoint** — `GET /api/frame.jpeg?src=<stream>` — alongside
`/api/streams`. That is the whole reason this brief exists.

## Why it would matter more than anything else in the media plan

Every route to a snapshot this app has costs memory it does not have:

| Route | What it costs |
| --- | --- |
| in-process decode (`in-process-decoders.md`) | ~46 MB decoder floor, ~57 MB peak on a 1080p H.265 capture |
| opening the live P2P pull that decode needs (`malloc-arenas.md`) | **~24 MB glibc arena block, permanently**, charged even when the profile is then refused |
| a camera-side JPEG (`cmd-snapshot.md`) | does not exist — closed, negative, after six probe runs |

Against a 125 MB idle and a 150 MB warning, that arithmetic does not close.

**A frame fetched over HTTP from a decoder Athom already runs costs this process none of it.** No WASM
module, no decoder floor, no arena block, no live pull of our own. It would make the whole
`in-process-decoders` chain optional rather than load-bearing, and it would work for exactly the
cameras that have no snapshot today (H.264 Main/High).

## What is unknown — all three have to be yes

1. **Is the API reachable from inside an app sandbox?** Unknown, and the thing the probe measures
   first. `api.listen` in `/run/go2rtc/go2rtc.yaml` says where it listens; the default is `:1984`.
   Anyone with SSH can read that file and answer half of this without running anything.
2. **Does a stream this app registers appear under a usable name?** `createVideoRTSP()` hands Homey a
   URL and Homey does the registering; whether the result is addressable as a go2rtc `src` is not
   knowable from the SDK's types.
3. **Is a stream even registered when nobody is watching?** go2rtc has the source only while the
   camera is publishing. A eufy station serves ONE attached camera at a time, which is the constraint
   `setupRtspVideo` already works around — so this is not free, it is just far cheaper than a decoder.

## The reason to be careful, stated before anyone builds on it

**This is an undocumented internal.** The Apps SDK offers `createVideo*`; it does not offer go2rtc.
And the report that revealed the path is itself the evidence that Athom changes it without notice — a
file-ownership change between two release candidates broke registration for every app using
`createVideoOther()`.

So the order matters: **measure first, then ask Athom, then build.** If the probe says yes, the
question to put to Athom is whether a supported way to reach a frame exists or could — not whether
they mind us reading `/run`. A feature resting on an internal that moved once will move again, and the
failure mode is a snapshot that silently stops working on a firmware bump.

**This app is not exposed to the reported regression.** It registers with `createVideoRTSP()`
(`lib/camera-device.ts`), not `createVideoOther()`, so `disableWebRTCProxy` is not a parameter it
passes. If users on 13.5.1-rc.3 report web playback failing while mobile works, that is the firmware
bug above and not this app.

## How to answer it

```
homey app settings set go2rtcProbe true   # or set it from the app's settings page
homey app run
```

`lib/go2rtc.ts` runs once at init and prints one line per GET. It is read-only throughout — `/api/streams`
lists, `/api/frame.jpeg` reads — so it cannot disturb playback a user is watching, and it is off by
default because it reaches an internal.

Three outcomes, all useful:

- **`ECONNREFUSED` / a timeout** — not reachable from the sandbox. That closes this brief, and closing
  it is worth as much as opening it: the memory arithmetic will bite again and this is the answer to
  the obvious next idea.
- **Reachable, no streams named** — open a camera in the web app and probe again; the stream may exist
  only while something is watching, which is itself the answer to unknown 3.
- **A frame comes back** — then the design question starts, and it is not "wire it up". It is which of
  `frame.jpeg` and the existing decoder is the primary path, what happens on a Homey Cloud install
  (which has no LAN route to the camera at all and therefore no RTSP for go2rtc to consume), and what
  this app does on the firmware release where the path moves.

## Rules that apply

`AGENTS.md`: no binary is bundled or downloaded, and that is unchanged here — go2rtc is Athom's
process, not ours, and this reaches it over HTTP. Nothing in this brief spawns anything.
