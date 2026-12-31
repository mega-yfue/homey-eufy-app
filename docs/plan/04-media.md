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
the camera itself when standalone. The app reads that stream and hands its video to Homey's player as
plain H.264 or H.265 over HTTP, on this Homey's LAN address. It passes through this process one picture at a time: nothing is
decoded, and a player that reads too slowly holds the station back instead of filling the heap.

```
station ── RTSP ──► lib/rtsp-relay.ts ──► lib/raw-video.ts ── H.264/H.265 over HTTP ──► Homey player (go2rtc)
```

Why not RTSP all the way: given a HomeBase 3's RTSP, Homey's player froze on an Android tablet after
34 to 186 seconds. A HomeBase announces parameter sets it then does not use, and sends each keyframe as one unit; which
of the two froze it is not known. The pictures between keyframes can come as one unit behind an SEI: dropped with
it, a HomeBase 3's live video showed keyframes only, one every other second. As plain H.264 the same camera played for ten minutes on that tablet.
The HTTP response also stays open when the camera ends its stream, about every five minutes. The next
stream continues in it after 12 to 14 seconds, and the viewer does not have to press Retry.

go2rtc stamps each picture with the moment it reads it, so the app writes them at the pace of the camera's own
clock. A HomeBase 3 was logged sending even timestamps and no lost packets, but in bursts with pauses of 0.8 to
1.4 s; passed on as they came, the video stuttered on two Android devices. The price is up to about a second of delay.

The station decides the picture size: a camera set to 4K Ultra was seen sending 1080p and 640×360. A
real 4K picture stayed black on that tablet. There is no sound, since the player cannot pass on AAC over
WebRTC. H.265 takes the same path as H.264, not yet measured on hardware.

The app does not convert the video, so the viewer's device must be able to play the codec the camera sends. That
codec can differ per route for the same camera: an S3 Pro (T8162) behind a HomeBase 3 sends H.264 over RTSP, but
H.265 over P2P, which the relay uses (a user's diagnostics report, 2026-12-31).

Registered with `homey.videos.createVideoOther({ demuxer })`, for the codec the camera last streamed, and a URL listener, on cameras that report the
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

Homey's video API is documented on Homey Pro (2023–2026), Homey Pro mini and **Homey Cloud**. Every
media path this app has still needs something Cloud does not have:

| | Needs | On Homey Cloud |
| --- | --- | --- |
| Live video over RTSP | a LAN route to the station | no — the app runs in Athom's datacenter |
| Live video over the loopback relay | a viewer that can reach the app's loopback URL | no — the viewer's own app opens the URL and fails ("unable to open the MRL 'http://127.0.0.1:…'"); an HLS playlist from a public app API route did not play either |
| Live video over WebRTC from the app | a P2P session, and the app encrypting a stream per viewer | not offered — see below |
| Snapshot image | a child `ffmpeg` | no — Cloud spawns nothing, ever |
| Event image | nothing but a pushed thumbnail | **yes** |

So a **Cloud install has the Event image and nothing else**, and the camera's Live video status says
so. WebRTC answered by the app was built for Cloud (October 2026) and removed again: the mobile app's
offer was answered, but every frame would have to come over P2P from the datacenter, each viewer
costs the app an encrypted stream in a process with a memory limit, and every viewed camera would be
carried through Athom's datacenter. Snapshots are unavailable on Cloud too — the decode needs
`ffmpeg`. `lib/platform.ts` isolates the difference; nothing else is gated by platform.

A HomeBase 3 on older firmware does not serve RTSP either — a device limitation, not a platform one
(`docs/investigations/nas-test-stream.md`), and the reason the loopback relay was built. A later firmware
turned it on.

### Which leg the LAN constraint is on — and why registering the video is not incidental

"RTSP is a LAN path" constrains the **Homey → station** leg, not the **viewer → Homey** one. A Homey
Pro runs **go2rtc**, and that is what serves a stream to someone who is not on the home network: its
config listens for WebRTC on `:8555` across all interfaces, with STUN servers and `stun:8555`
candidates — a NAT-traversal setup, not a LAN one (`docs/investigations/go2rtc-frame.md` quotes it).

So the shape is: this app hands Homey a URL on the Homey itself; Homey registers it with go2rtc; go2rtc, which
is *inside the customer's home*, pulls that stream and relays it out. **The viewer can be
anywhere.**

That is the whole reason to register the video with Homey rather than surface a URL for a client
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

**That refresh alone is always too early, so there is a second one.** The SDK takes the thumbnail's URL
off the same push that carries the detection, hands the URL to a downloader, and emits the semantic
event in the same tick; a retained image is replaced only once a newer one has been fetched and
validated. So at the instant the detection fires, `snapshotStored()` still answers the PREVIOUS event's
picture — a Flow that attaches the Event image straight after its trigger attaches the last person, not
this one. Nothing can be subscribed to: the retained-thumbnail store is passive by contract and exposes
neither the arrival nor the sequence number behind it. What the app can do is look at the bytes, which
is what `lib/event-image.ts` does — a fingerprint taken as the detection fires, and the same
fingerprint taken twice a second until it differs or twenty seconds pass. A look reads a buffer the SDK
already holds, so it costs one hash and no I/O; the hash, rather than the previous picture, is what is
kept, because a JPEG per camera pinned past the SDK's own retention is memory this host does not have.

The camera runs that wait on every detection and refreshes the image again when the picture lands, so
the tile catches up on its own. The **Event image condition card** (`eufy_camera_event_image` /
`eufy_doorbell_event_image`, `CLIENT_CONDITIONS` in `lib/flow.ts`) is the same wait exposed to a Flow:
dropped between a detection trigger and the card that sends the picture, it holds until the new
thumbnail is retained, then updates the image so the send reads the new bytes. A detection that brings
no thumbnail answers no rather than hanging — which is why it is a condition and not a delay.

**The Snapshot image is on demand.** Homey calls an image's producer whenever it draws the tile, so a
producer that captured live would open a P2P stream every time a dashboard rendered — on a battery
camera, repeatedly, for nobody. Instead the Snapshot image serves the last still taken, and a **Take a
snapshot** press is what takes a new one: the button on the tile (`eufy_snapshot`) and the Flow card
of the same name, running the same work. Until one is taken it borrows the push thumbnail ONCE, so the
tile does not start blank.

**Borrowed once, not followed** (`lib/snapshot-image.ts`). Reading the retained thumbnail on every
render is what tied the two images together: it is the Event image's picture, so every detection that
replaced it also replaced what the Snapshot tile drew next, and the Snapshot image was a second Event
image wearing another name. The first render that finds a usable thumbnail keeps the tile from
starting blank; after it, this image answers only with stills the button produced. Nothing is pinned
to hold the seed — the source simply refuses, and the last-good cache below keeps serving the picture
the tile already has.

The button is installed from evidence like every other capability — the `camera` capability has to
publish `live`, the pull a still is decoded from — and it is MOMENTARY: `getable: false`, no Insights,
no state to read back. That is the distinction the RTSP publish switch failed: a capability that shows
a value has to be able to keep it current, and an action has no value to show.

**Never a broken image.** Both images are wrapped in a last-good cache (`lib/last-good-image.ts`): a
render whose capture fails serves the last good JPEG, or an embedded "No image" placeholder when there
is none. Fresh payloads are sniffed as bounded JPEGs, so an error page returned instead of a throw
cannot poison the cache.

### Only one of the three paths spawns anything

| | Path | Spawns a binary |
| --- | --- | --- |
| Live video | eufy's own RTSP; Homey pulls from the station | **no** — the app is out of the media path |
| Event image | `snapshotStored()` → retained push thumbnail | **no** — it is already a JPEG |
| Snapshot image | a keyframe piped through `ffmpeg` | **yes** — a child, and it is the only decoder |

**There is an `ffmpeg`, and it is downloaded rather than bundled.** An earlier version of this document
said the opposite at length — that no Homey can exec a binary, so the only working shape would be one
shipped per architecture, a trade this app declined. That was measured wrong twice over, and
[investigations/in-process-decoders.md](../investigations/in-process-decoders.md) records how: an app
CAN exec a binary, from its own bundle or from `/userdata`, and the platform does not charge it for the
child's memory.

So the on-demand snapshot is one route with one decoder:

- **`camera().live()` → `lib/snapshot.ts` → `lib/ffmpeg.ts`.** The SDK delivers Annex-B frames over
  P2P; the first keyframe carrying parameter sets is piped to a musl static `ffmpeg` fetched once into
  `/userdata/bin`, and a JPEG comes back on its stdout. Nothing touches the disk and this process holds
  kilobytes at each end.

The stream is a SHARED consumer, so a snapshot taken while someone is watching costs nothing extra on
the wire; on an idle camera it is the call that opens the pull, which is why it closes promptly.

**A camera already publishing over RTSP is captured off that instead, and it is strictly cheaper.**
`ffmpeg` connects to the LAN address, takes a frame and hands back a JPEG: no live pull, nothing
crossing this process, no camera woken — the one capture that does not move the memory figure at all,
which on a host with ~31 MB of discretionary budget is the whole argument. It also covers two cameras
the P2P route cannot: one the SDK bound no `live` on, and one whose profile the decoder refused.

**A stored address is not proof it serves.** It is written when one WAS served, but a publication is
withdrawn on idle and its embedded credentials regenerate on every publish toggle, so an hour-old
value says nothing about now. A `DESCRIBE` answers for the present and answers fast — a serving
station replies in milliseconds, one without an RTSP server refuses the connection just as quickly — and anything
else (silence, a 401 from rotated credentials) falls through to P2P rather than being waited on. The
probe is bounded at a second, because it sits in front of the route it might not take.

**A camera that is not already serving is asked**, the same way a viewer opening the tile asks it:
`RtspPublication.url()` publishes, waits for the stream to answer, and the ordinary idle window
withdraws it about a minute later. Two snapshots inside that minute share one publication; a Flow
taking one every thirty seconds holds the camera published, exactly as a viewer watching it would.

That is a reversal, and the numbers are why. The alternative for a camera that is not serving is the
P2P pull — which wakes the camera just the same, *and* opens a live media session through this
process, the single most expensive thing here. Publishing costs one param write and then hands the
address to a child that talks to the station directly. Both wake the camera; only one is charged to
the app.

**The snapshot waits 4 s for it, then uses P2P.** Homey gives a Flow card 10 s, and a camera whose RTSP
never comes up used to spend 40 s of it first. A station that serves does so within 2 s.

It is still not asked where asking would be wrong: with **live video off** there is no publication to
ask for, which is that setting's own promise kept — those cameras go straight to P2P, and a stream a
NAS turned on is read, never touched.

**Memory stopped being the interesting number.** A capture costs this process about **1 MB**, measured
end to end over five captures, because a child's working set is not charged to the app. What remains is
the live stream's ~24 MB glibc arena block, charged once per process by the STREAM rather than by the
decode (`investigations/malloc-arenas.md`) — and it is charged whether the frame is then decoded or
refused. There was a `headroomFor()` gate here that refused a capture unless the host could be shown to
have room; it is gone. What it could read was a cgroup, on a host whose kill is a userspace watchdog
reading `mem.rss`, and on the reference Homey Pro it could read nothing at all — so it refused every
camera rather than measuring anything.

**What has no Snapshot image is a host that cannot spawn a binary**: Homey Cloud spawns nothing, ever.
Those cameras still show the Event image, which needs no decoder. The first capture on any other host
fetches ~57 MB and takes a few seconds longer than the rest.
**What is still refused.** AV1, which `ffmpeg` could decode but this app does not pipe to it — no
eufy camera is known to emit it, and `lib/snapshot.ts` raises `UnsupportedStreamError` rather than
guessing at a demuxer. Every H.264 profile is covered, CABAC included; so is H.265. The profiles an
in-process decoder used to refuse are the reason that decoder left — the numbers are in
[investigations/in-process-decoders.md](../investigations/in-process-decoders.md). What each camera
actually streams is per unit, and answering it now means reading `lib/snapshot.ts` against an account
by hand — the probe that used to do it has been removed.

### The publish switch outlives the app, so ownership has to as well

RTSP publication is a persistent DEVICE setting, not a session — the SDK says so, and it means the app
can be killed (a crash, an update, the memory watchdog) with a switch it turned on still on. On the
next run the device reports itself published, so an app that decides ownership from that reading alone
adopts nothing, withdraws nothing, and leaves the camera publishing for good. On a battery model that
is the drain that ends the day, and it is self-perpetuating: every restart re-reads the same leftover
as somebody else's.

Two rules, both in `lib/rtsp-video.ts` and `lib/camera-device.ts`:

- **Ownership is persisted**, in the device store, the moment the switch is written — and cleared only
  when a withdrawal has gone through. A camera whose store says "ours" is withdrawn on connect.
- **A stale reading is not evidence.** `getProperties()` answers a cache that refreshes from the cloud
  record at connect and from realtime after that; with P2P down it simply stops moving. A reading
  older than two minutes reads as `undefined` — nothing to go on — which publishes and OWNS, rather
  than deferring to a value that may be this app's own leftover.
- **A reading is dated, and one older than the write it is being read against says nothing.** The
  publish switch is ANNOUNCED when the station starts the stream and then nothing moves it, so the
  value on hand when the tile closes is the stream's own birth announcement — a minute old and about
  the publication now being withdrawn. Read undated it reported every single withdrawal as refused
  (observed the day a HomeBase 3 firmware update turned RTSP on: `withdraw sent, but the device still
  reports its publication ON`, on every camera, every time), and a withdrawal reported as refused
  leaves the publication held open. So a withdrawal is confirmed against the STREAM — a `DESCRIBE` on
  the address just served, which answers the present tense for one LAN round-trip and asks the camera
  nothing — and the reported switch is believed only where it was read after the write it is being
  asked about. Same rule on the next attach: a reading older than this app's own last withdraw cannot
  make that publication somebody else's.
- **A withdrawal that really was refused is re-sent on a timer.** "The next attach withdraws it again"
  cannot be the whole answer, because the publication went idle BECAUSE the last viewer closed the
  tile: the traffic the retry was riding on is the traffic that stopped. Three spaced tries (1 min,
  5 min, 20 min) cover a device that was busy, waking or mid-reboot without becoming a sweeper poking a
  battery camera every twenty seconds; after them the switch stays OWNED but unattended, so the next
  attach and the next restart still withdraw it.

A publication that really was somebody else's (a NAS, the vendor app) is still never touched.

## What a person can change, and what they can read

| | Where | |
| --- | --- | --- |
| **Live video** | a capability, `eufy_live_video` | `off` · `rtsp` (default) · `local`. Off registers nothing, so the camera is never published or woken for a tile; `local` is the only value that spends this app's memory. Moving it re-decides on the spot — the listener schedules the rework for the next tick rather than making Homey wait on a camera waking — and turning it off withdraws any publication this app holds. |
| **Device / station serial** | driver settings | Every driver, not just cameras. The station serial answers the question behind most odd behaviour here: which HomeBase a camera is attached to, and therefore whether it can serve RTSP at all. |
| **Take a snapshot** | a capability, `eufy_snapshot`, and a Flow card of the same name | A press opens the camera briefly, keeps the still, and updates the Snapshot image. Offered where the SDK publishes `camera.live`; the card also covers the rare camera with no `live` whose station is already serving RTSP. |
| **RTSP address** | a driver setting, cameras and doorbells | Written when one is actually SERVED, never looked up on demand — reading it means publishing the camera and asking the station over P2P, and a settings screen must not wake a camera to fill in a field. Credentials included, deliberately: pasting it into a NAS or VLC is the point of showing it. |

Live video is a **capability** and not a setting for the reason [03](./03-capabilities-and-flows.md)
already gives for configuration generally: Homey declares settings statically per driver while this
app resolves everything per device, so a setting has to be shown to devices that do not have it. It
was an exception to that rule until the cost was plain — every camera offered the choice, including
ones with nothing able to serve it — and `lib/preferences.ts` is where it went.

The **RTSP address** is the one control that could not follow it, and deliberately: it embeds the
camera's credentials, and `WITHHELD` states it must never become a visible capability, because a tile
sensor would put a secret on screen and a permanent time-series of it into Insights. A settings label
is the exception, so it stays a setting, on the two tiles whose devices can have one.

The **RTSP publish switch is not offered at all** — no button, no Flow card, `WITHHELD` beside the
address. It is not a setting on these cameras, it is the machinery above: this app turns it on when a
tile opens and withdraws it a minute after the last viewer leaves, so a second hand on the same switch
publishes a camera nothing is watching (the idle sweeper then withdraws it under the person who
pressed it) or kills a stream the app believes it is serving. It could not show the truth either: the
switch is announced when the station STARTS a stream and nothing moves the reading after, so the
button sat lit for cameras the eufy app itself showed as off — reported from the field, and the same
stale announcement the withdrawal rules above are about. Live video is the control; publication is a
consequence of somebody watching.

There is no app-level settings page. It was information-only, and Homey Cloud has none — so the
identifiers moved onto the devices themselves, where they are per-device anyway.

## Recording and audio

`record(seconds)` and `talkback()` both exist on the SDK, but stay out of v1:

- **Recording** opens its own pull rather than joining a shared source, so it costs a second concurrent
  stream on a camera that may already be streaming. A resource decision, not a feature one — and Homey
  has no first-party "save this clip" surface to hang it on.
- **Talkback** has no Homey surface to expose two-way audio through on a camera tile. The capability is
  there when one appears.

## Memory

The old design's ceiling — the app killed when a stream started — is gone **for live video over RTSP**,
by construction: the app never holds a frame; there is no media server, no muxer, and no fragment
window in the heap.

The snapshot has since been measured rather than reasoned about. A capture is transient (one keyframe,
then freed) and **coalesced** — concurrent requests for the same camera share one capture rather than
opening two streams — and it now costs about **1 MB** of this process, because the decode happens in a
child and the platform does not charge an app for its children. Against a measured idle of **119 MB**
and Athom's stated limit of **150 MB RSS** (2026-09-10 — a hard figure; the ~160 MB forced stop this
repo reasoned against before that date does not exist), that is no longer a number worth gating on,
which is why nothing gates on it. An earlier `headroomFor()` did, on figures from an in-process decoder that peaked near 50 MB a
capture; both are gone. `investigations/in-process-decoders.md` carries every figure and how it was
taken.

What is still charged is the **live pull**: roughly 24 MB of glibc arena per process the first time a
stream opens, held by the STREAM rather than by anything downstream of it, and never returned
(`investigations/malloc-arenas.md`). `lib/live-egress.ts` pays it once and shares the pull; RTSP does
not pay it at all.

`process.memoryUsage()` throws on Homey, so `lib/memory.ts` reads V8 directly, and `app.ts` logs a
high-water line when heap-plus-external climbs past its last high. A snapshot decode is the one thing
that moves it; a stable app prints a handful of lines at start-up and then goes quiet.

## The live pull in a child process — tried, and removed

A forked Node process (v0.29 to v0.30.4) was meant to keep the live pull off this app's books. No log shows it
starting on a Homey. The fork failed with `ENOENT` on Node 22 and on Node 26: `process.execPath` is not on disk, and
`/proc/self/exe`, tried next, is not visible there either. Relayed streams always ran in this process, and still do:
one H.264 camera cost about 2 MB over four minutes on a Homey Pro 2026 (Node 26). Only a self-contained binary runs
as a child, see below.

## The child process — measured, and it is what ships

A worker thread shares its parent's RSS, which is the number the watchdog kills on; a child process does
not. Measured on the reference Homey Pro: **a child's memory is not charged to the app.** A 1080p
pipeline held open for two minutes left this app's heap flat at 29 MB and its RSS within noise of idle;
charged, the reading would have been 250+.

Getting there took two wrong conclusions, both kept in
[investigations/in-process-decoders.md](../investigations/in-process-decoders.md) rather than tidied
away, because each was a probe defect that read as a platform verdict:

- **`stdio: "ignore"` fails every spawn.** libuv opens `/dev/null` per ignored descriptor and this
  namespace has none, so `ENOENT` comes back against the command — for files that demonstrably exist.
  Default pipes are the working shape.
- **A glibc build dies before printing its version.** `std::random_device` cannot open `/dev/urandom`,
  absent for the same reason. The build must be musl.

What is settled:

- **A binary runs — from the bundle, and from `/userdata`.** Both measured, which is why `ffmpeg` is
  downloaded once into `/userdata/bin` rather than shipped: a Homey Pro needs one build and a
  self-hosted install may need another, so ~88 MB of bundle is a choice rather than the price of entry.
  `martijnpoppen/com.eufylife.security` does the same in production, and the `mediamtx` it bundles is
  proof a loopback re-serve is buildable.
- **A Node child does not**, because `process.execPath` names a path that is not on disk and no `node`
  exists anywhere on the filesystem. A self-contained binary is the only child shape — not a shell
  script either, whose shebang has no interpreter to resolve.
- **Homey Cloud spawns nothing, ever**, and this app targets `["local", "cloud"]`. A Cloud install has
  no Snapshot image at all; its cameras still show the Event image, which needs no decoder.

## Live video where the station will not serve it

A HomeBase 3 on older firmware refuses TCP 554, so cameras behind one have no live tile and `camera().live()` is
the only other source of frames. `lib/live-egress.ts` serves them over HTTP on this Homey (an H.265 camera by its LAN address, `playUrl()`) and registers the
URL with `createVideoOther`, whose documented `demuxer` option — `'h264' | 'h265' | 'mpegts' | 'ts'`,
"only used for raw streams" — says the frontend reads raw Annex-B, which is what the camera already
sends. But that demuxer is fixed at registration, before a single frame says which codec the camera
sends, and the codec varies per camera, not per station: over P2P behind a HomeBase 3 an E340 doorbell (T8214) sends H.264
and an S3 Pro (T8162), S3 (T8160) or S340 (T8170) sends H.265 (user logs in mega-yfue/ha-eufy-sdk#170 and
mega-yfue/ha-eufy-sdk-bridge#134); cameras behind a HomeBase S1 Pro were seen sending H.265. Registered as
`h264`, an S1 Pro camera's tile failed with *"unable to open the MRL 'http/h264://…'"*. Fragmented MP4
(a muxer since removed), whose init segment names the codec, was tried next and does not play: on a Homey Pro,
with an H.265 camera, the player connected, took the init segment and never read again. So the egress
serves **raw Annex-B** and the demuxer is chosen per camera: the codec its frames last carried on this path, kept in
the device store apart from the RTSP path's, and `h265` for a camera never relayed. A pull whose frames disagree with the
registration re-registers the same URL with the right demuxer (`matchDemuxer()` in
`lib/camera-device.ts`), so a camera is wrong at most once per path, on its first view there.

Opt-in per camera, and reached only after the RTSP path declines, so a camera whose station serves
RTSP is untouched. One device setting carries all three answers — off, RTSP only (the default), or
RTSP with the relay behind it — because a station that refuses RTSP is not a reason to spend memory
on a camera nobody watches. A camera that reports no RTSP has nothing to prefer, so its setting is moved to
the relay once, and back if it reports RTSP later (`relayDefault` in `lib/preferences.ts`); a person's own
choice holds. **Off is a real choice**: RTSP costs this app nothing, but registering it
still publishes the camera at play time, which wakes it, spends its battery and takes the station's
one serving slot. Three
rules keep video out of this app's memory, which is what an in-process media server gets wrong: the
pull is **lazy** (an unwatched camera is never woken), **shared** (one pull, every viewer), and
**lossy** (a viewer that falls behind loses frames to the next keyframe rather than buffering).

**Lazy means released, not lingered on.** A station serves ONE camera at a time and the SDK arbitrates
by consumer count — a sibling pull nobody is attached to is dropped so the camera somebody just asked
for can start, and it keeps a stopped source ~8 s of its own so reopening the same camera stays cheap.
Holding a consumer here to make that reopen cheap duplicates the SDK's grace and defeats its
arbitration: an unwatched camera counts as watched, and the next camera opened is refused with *"the
station is already serving channel N to a viewer"*. Measured 3.6 s after a player left.

**Two cameras genuinely watched at once is a real conflict, and the newest request wins.** The SDK
refuses rather than deciding, on purpose — whether taking the channel from a sibling is wanted depends
on who is attached to each pull, which one stream cannot see and the egress can. So a start refused
for that reason stops this app's other pulls and retries once. Reactive rather than pre-emptive: this
layer cannot tell which cameras share a station, so a camera on a different one is never stopped for
nothing. A failed start is also forgotten as it fails — the cached rejection meant a camera refused
once could never be opened again, which on hardware was four identical refusals in twenty seconds with
the retry never reaching the SDK.

**All three unknowns are closed on hardware: the stream plays in Homey.** `createVideoOther` exists on a Homey Pro
(the manager offers `createVideoDASH/HLS/Other/RTMP/RTSP/WebRTC`, `getVideo`, `unregisterVideo`,
`reviveVideo`), **an app may listen on a loopback port**, and **Homey's frontend pulls that URL and
demuxes raw Annex-B** — `demuxer: 'h264'` for an H.264 camera and `demuxer: 'h265'` for an H.265 one,
both measured, the second from a camera on a different network than the Homey, reached over P2P.

**A battery camera's pull is budgeted, and the budget is a question.** The SDK bounds a continuous
stream to ~45 s, then fires `budget` with an `extend()` handle and ~10 s of grace before stopping the
pull to protect the cell. Only the egress knows whether anyone is still watching, so it answers:
extend while a viewer is attached, stay silent when none is. Unanswered, a watched stream died every
~55 s and Homey's player reconnected into a fresh pull — measured, before it was wired.

**RTSP is chosen at registration and can only be disproved at play time.** A HomeBase 3 on
older firmware refuses TCP 554, but its cameras report the publish switch like any other, so registration succeeds and the first
viewer is what discovers nothing is listening. The device switches itself to the local URL there,
once, and keeps it for the session — see `switchToLocalVideo()` in `lib/camera-device.ts`. A reachable
camera that has never served RTSP keeps it across restarts too, and its snapshots skip RTSP, until an app
update or a change of the Live video setting. Choosing up
front would mean publishing every camera on connect to probe it, which wakes four cameras to answer a
question nobody asked.
