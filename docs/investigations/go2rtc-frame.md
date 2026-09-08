# Homey runs go2rtc. Can an app ask it for a still?

**Status:** **closed, negative — but not for the reason this brief first gave.** The API *is* reachable
from inside an app on a Homey Pro, and it does name our stream. What refuses is the frame endpoint
itself: rendering a still needs go2rtc's `exec` module to run ffmpeg, and Homey keeps `exec` out
deliberately. Measured, not inferred. The probe ships (off by default) because it is what produced
that answer.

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

## The config, and why it did not settle it (2026-09-08)

`ss` on a rooted Homey Pro showed go2rtc holding **8554** (its RTSP server, loopback) and **8555**
(WebRTC over TCP) and nothing else. `/run/go2rtc/go2rtc.yaml` then explained why, in Athom's own words:

```yaml
api:
  # No TCP listener: the management API is only exposed on a Unix socket that
  # sits outside every app chroot, so app processes (chrooted UID/GID 2000)
  # cannot reach it.
  listen: ""
  unix_listen: "/run/go2rtc/sock/go2rtc-api.sock"
  # Only expose the handlers Homey actually uses. This drops /api/config,
  # /api/restart, /api/exit and the exec module from the API surface.
  allow_paths: [/api, /api/streams, /api/webrtc]
```

That config says the API has no TCP listener, sits on a Unix socket outside every app chroot, and
exposes an allow-list of three paths that does not include the frame endpoint. **An earlier revision
of this brief concluded from that alone that an app cannot reach the API at all. That was wrong, and
the measurement below is what caught it** — the yaml above was reported as coming from *Homey Docker*,
and it is evidently not the configuration a Homey Pro runs.

## What actually happens, measured from inside an app (2026-09-08)

`lib/go2rtc.ts` on a Homey Pro, against `http://127.0.0.1:1984`:

```
GET /api/streams                 200 application/json  147B
  {"video_<uuid>":{"producers":[{"url":"rtsp://<redacted>@<cam-lan-ip>/live0"}],"consumers":[]}}
GET /api/frame.jpeg?src=video_<uuid>   500 text/plain  51B
  exec: "ffmpeg": …
```

So, one at a time:

| Question | Answer |
| --- | --- |
| Is the API reachable from an app sandbox? | **Yes** — 200 over TCP on 1984 |
| Does our registered stream appear under a usable name? | **Yes** — `video_<uuid>`, with our RTSP URL as its producer |
| Does the frame endpoint work? | **No** — `500 exec: "ffmpeg"` |

**The blocker is `exec`, and that part of the lock-down is real.** go2rtc renders a still by shelling
out to ffmpeg through its `exec` module. Homey's config keeps `exec` out of `app.modules`, and the
comment beside it says exactly why: it is what stops an app-supplied `exec:` source URL running
commands. A reachable API does not get you past that, because the still needs the module the
lock-down removes.

Which also means **the same argument disposes of the other still-shaped endpoints**. MJPEG from an
H.264 or H.265 source is a transcode, and a transcode is ffmpeg, and ffmpeg is `exec`. There is no
"try `/api/stream.mjpeg` instead" hiding here.

### A correction to this brief's own earlier reading

An earlier revision inferred from the bug report that **Homey registers streams by editing the yaml,
"which is what you do when the API is off"**. That was wrong. The config says
`# Streams are registered dynamically via API`, and the file's own header says it is auto-generated
and must not be edited by hand.

What reconciles the two is that **go2rtc persists a dynamically added stream back to its config
file.** So registration goes over the socket, and the write that failed with
`open /run/go2rtc/go2rtc.yaml: permission denied` was go2rtc persisting the result — with the file
owned `0:0` and go2rtc running as 2001. Changing the owner to 2001 fixed the persist, which is exactly
what the reporter observed. The API was never off; only the write at the end of it was failing.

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

## The probe stays

An earlier revision deleted `lib/go2rtc.ts` on the reasoning that it "can never answer". It answered.
Restored, still off unless the `go2rtcProbe` app setting is set, still read-only.

It earns its place twice over now: it is what caught this brief inferring the wrong conclusion from a
config that turned out not to be the one running, and it is what would notice if either half of the
current answer ever changed — the API closing, or `exec` being enabled.

## What would have to change for this to reopen

Athom enabling the `exec` module. That is not an omission to be fixed: the config comment shows it was
excluded precisely so an app cannot cause command execution through the allowed `/api/streams`
endpoint. Enabling it would reverse a security decision, and it would not be done for us.

So this is closed, and the closing evidence is a 500 rather than an argument.

**This app is not exposed to the reported regression.** It registers with `createVideoRTSP()`
(`lib/camera-device.ts`), not `createVideoOther()`, so `disableWebRTCProxy` is not a parameter it
passes. If users on 13.5.1-rc.3 report web playback failing while mobile works, that is the firmware
bug and not this app.

**The probe now redacts what it prints, and the first run is why.** `/api/streams` returns each
stream's producer URL, and for a stream this app registered that is the camera's RTSP URL **with its
username and password in it**. Truncating to 300 characters is not redaction — the credentials are at
the front, and the first run of this printed a working set into a log that was then pasted elsewhere.
Every `//user:pass@` in the body is stripped now, not just the first, since a listing can name several
streams; a test asserts it. Anyone who ran the earlier version should treat those camera credentials
as disclosed and rotate them.

## Rules that apply

`AGENTS.md`: no binary is bundled or downloaded, and that is unchanged here — go2rtc is Athom's
process, not ours, and this reaches it over HTTP. Nothing in this brief spawns anything.
