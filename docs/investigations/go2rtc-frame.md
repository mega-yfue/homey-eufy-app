# Homey runs go2rtc. Can an app ask it for a still?

**Status:** **all but closed, negative — go2rtc's HTTP API is not listening on a Homey Pro.** The
frame endpoint this brief was written around lives on that API, so there is nothing to reach. One
confirmation remains (below). The probe stays because it costs nothing and answers instantly if a
firmware ever turns the API on.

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

## What the ports say (2026-09-08)

`ss` on a rooted Homey Pro, for the go2rtc process:

```
LISTEN 0 4096  127.0.0.1:8554  0.0.0.0:*  users:(("go2rtc",pid=1000,fd=6))
LISTEN 0 4096          *:8555          *:*  users:(("go2rtc",pid=1000,fd=7))
```

Two sockets, and **neither is the API**:

| Port | What go2rtc uses it for | Bound to |
| --- | --- | --- |
| 8554 | its RTSP server | loopback only |
| 8555 | WebRTC over TCP | all interfaces |
| **1984** | **the HTTP API, and `/api/frame.jpeg` with it** | **absent** |

**`/api/frame.jpeg` is served by the HTTP API.** No API, no frame endpoint — and no `/api/streams`
either, so the probe's first GET is the one that answers, and it will answer `ECONNREFUSED` for a
reason that has nothing to do with the app sandbox.

**This also explains the bug report that started the brief.** If Homey registered streams through the
API, it would not need to write `/run/go2rtc/go2rtc.yaml` at all — and the failure was precisely
`open /run/go2rtc/go2rtc.yaml: permission denied`. Homey adds a stream by **editing go2rtc's config
file** and letting it reload, which is exactly what you do when the API is off. The API being absent
is a configuration choice, not an oversight, and the registration path depends on it.

### The one check that would close this outright

`api:` in `/run/go2rtc/go2rtc.yaml`. An empty `listen` is go2rtc's way of disabling the API, and
reading that key turns "no socket is listening right now" into "it is configured off". Anyone with
root on a Homey can answer it in one `cat`, and it is worth asking for while someone has the shell
open — a disabled API could be re-enabled by a firmware update without anyone announcing it, whereas
a deliberate `listen: ""` says the door is meant to be shut.

### What 8554 is not

go2rtc serving RTSP on loopback is real, and it is not a way around this. Pulling
`rtsp://127.0.0.1:8554/<stream>` would hand this app a *stream*, which is the thing it already has —
it would still need a decoder, still pay the decoder floor, and still need the camera publishing. The
memory arithmetic is unchanged by it. The value of the frame endpoint was never the transport; it was
that **something else does the decoding**.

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

## The three unknowns, and where the ports left them

1. **Is the API reachable from inside an app sandbox?** ~~Unknown~~ — **moot. There is no API socket
   to reach.** The sandbox question never gets asked, because nothing is listening on the host either.
2. **Does a stream this app registers appear under a usable name?** Unanswerable without `/api/streams`,
   and unnecessary now.
3. **Is a stream even registered when nobody is watching?** Same. Worth keeping on the record because
   it would have bitten anyway: go2rtc has the source only while the camera is publishing, and a eufy
   station serves ONE attached camera at a time — the constraint `setupRtspVideo` already works around.
   Even a working frame endpoint would have inherited it.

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

**`ECONNREFUSED` is the expected result now**, and for a reason the probe cannot see: nothing is
listening on 1984 at all. Run it anyway if a firmware changes and someone wants to re-ask — it costs
one GET and two seconds — but do not read a refusal as "the sandbox blocks it". The port measurement
above is the stronger evidence, and it was taken from outside the sandbox.

If a future firmware ever does answer, the design question starts and it is not "wire it up": which of
`frame.jpeg` and the existing decoder is the primary path, what happens on a Homey Cloud install
(which has no LAN route to the camera at all, so there is no RTSP for go2rtc to consume), and what
this app does on the release where the path moves again.

## Rules that apply

`AGENTS.md`: no binary is bundled or downloaded, and that is unchanged here — go2rtc is Athom's
process, not ours, and this reaches it over HTTP. Nothing in this brief spawns anything.
