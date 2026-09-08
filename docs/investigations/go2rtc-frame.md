# Homey runs go2rtc. Can an app ask it for a still?

**Status:** **closed, negative, and deliberately so.** Homey's go2rtc config has been read. The API is
reachable only on a Unix socket placed outside every app chroot, and its exposed paths are an
allow-list that does not include the frame endpoint. An app cannot reach it, by design, and Athom's
own comments say that is the intent. No probe ships — there is nothing left for one to measure.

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

## The config settles it (2026-09-08)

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

**Three independent locks, any one of which closes this:**

1. **No TCP listener.** `listen: ""` — there is no port to connect to, which is what the `ss` output
   was showing.
2. **The Unix socket is outside every app chroot.** So it cannot be reached as a file either, and the
   comment says that placement is the point. Apps run chrooted as UID/GID 2000; go2rtc runs as 2001.
3. **`allow_paths` does not include the frame endpoint.** Even with socket access, only `/api`,
   `/api/streams` and `/api/webrtc` are served. `/api/frame.jpeg` is not among them.

This is not an oversight anyone might reverse by accident. The neighbouring comment — that keeping
`exec` out of `app.modules` is what stops an app-supplied `exec:` source URL running through the
allowed `/api/streams` endpoint — shows the app boundary here has been threat-modelled deliberately.
A firmware that opened the API to apps would be reversing a security decision, not fixing an omission.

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

## What is left of the three unknowns

1. **Is the API reachable from inside an app sandbox?** **No, by design** — no TCP listener, and a
   Unix socket placed outside every app chroot.
2. **Does a stream this app registers appear under a usable name?** Unanswerable and unnecessary;
   `/api/streams` is allow-listed but unreachable, and the frame endpoint is not allow-listed at all.
3. **Is a stream even registered when nobody is watching?** Moot, but worth keeping on the record: it
   would have bitten regardless. go2rtc has the source only while the camera is publishing, and a eufy
   station serves ONE attached camera at a time — the constraint `setupRtspVideo` already works
   around. Even a working frame endpoint would have inherited it.

## No probe ships

An earlier revision of this work added `lib/go2rtc.ts` — a read-only GET behind a setting — to measure
unknown 1 from inside the app. It is deleted. The config answers the question better than the probe
could: a refusal from inside the sandbox cannot distinguish "blocked here" from "nothing listening
anywhere", and the yaml says both, plus a third lock the probe would never have seen.

Keeping it would have meant shipping diagnostic code in a consumer app to re-ask a question with a
documented answer. If a firmware ever opens the API to apps, that is a deliberate reversal of a
security boundary and will be announced; re-adding twenty lines then is cheaper than carrying them
now.

**This app is not exposed to the reported regression.** It registers with `createVideoRTSP()`
(`lib/camera-device.ts`), not `createVideoOther()`, so `disableWebRTCProxy` is not a parameter it
passes. If users on 13.5.1-rc.3 report web playback failing while mobile works, that is the firmware
bug and not this app.

## Rules that apply

`AGENTS.md`: no binary is bundled or downloaded, and that is unchanged here — go2rtc is Athom's
process, not ours, and this reaches it over HTTP. Nothing in this brief spawns anything.
