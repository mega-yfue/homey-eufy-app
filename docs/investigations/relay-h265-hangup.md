# When Homey's proxy fails a viewer: the app opens the URL itself

**Status: open, with a workaround built that no phone has confirmed yet; extended to H.264 on 2026-12-28 (see the end). Observed in user diagnostics, not reproduced on the maintainers' hardware. That the
failure depends on the viewing client is confirmed; the mechanism below is still a hypothesis.**

## What the reports show

Every diagnostics report on builds v0.26.0–v0.28.6 that contains a relay session (`[live]` lines from
`lib/live-egress.ts`) was read, 2026-12-02. Six reports, at least three households.

| Build | Format served | Camera codec | What the player did |
| --- | --- | --- | --- |
| v0.26.0 | fMP4 | H.264, 1024x768 | played for minutes, `0 KiB queued` throughout |
| v0.26.0 | fMP4 | H.265, 1920x1080 | stayed connected, stopped reading: the queue grew until frames were dropped |
| v0.28.2 | raw | not logged (HomeBase S1 Pro) | left 2–26 ms after the first bytes, six times out of six |
| v0.28.3 | raw | not logged (HomeBase S1 Pro) | the same, four out of four |
| v0.28.6 | raw | H.265 (HomeBase S1 Pro, Homey Pro 2023) | the same, three out of three |

The v0.28.6 report carries the first-frame line added in v0.28.4, and the head of the stream is
well-formed: a 4-byte start code at offset 0, then VPS, SPS, PPS, three prefix SEI and an IDR
(`4001 4201 4401 4e01 4e01 4e01 2601`). The player connects, waits the 3–4 s the pull takes to deliver
a keyframe, is handed that access unit and closes the socket within milliseconds — every time. It is
not a timeout: the hang-up tracks the first write, not the connect.

The Homey mobile app (iOS) then shows *"player is unable to open the MRL
'http/h26x://127.0.0.1:<port>/<path>'"*.

No report in the set shows an H.265 relay session that played, in either format. `docs/plan/04-media.md`
records one that did, measured by a maintainer; what differed there (the viewing client, the Homey
model) is not known.

## What that rules out

- **Not a v0.28.6 regression.** The pattern is identical on v0.28.2, from the same household.
- **Not a malformed stream head**, by NAL order and start code.
- **Not the demuxer registration being wrong for the codec** — these cameras are registered `h265`
  and send H.265.

## Hypothesis

Two different things open the URL, in sequence:

1. Something **on the Homey** — its stream proxy — connects over loopback. This is the "player" the
   egress logs. It reads enough to learn the codec and hangs up, which is what a proxy does when the
   viewer it is serving cannot take that codec. An H.264 relay plays through the same path.
2. The **viewer's own app** then falls back to opening the registered URL itself, with VLC. The URL is
   loopback, so on a phone it names the phone, and the error above is the result. `docs/plan/04-media.md`
   already records this fallback for Homey Cloud.

If that is right, the relay as built can only ever play what Homey's proxy will pass on to the viewer
in hand, and the direct fallback that could play raw H.265 is closed by the loopback bind.

## Confirmed: it depends on the viewer

The household behind the v0.28.6 report opened the same cameras in the Homey web app in a browser
(2026-12-04) and they play there; the iOS app still fails. Same Homey, same relay, same H.265 stream,
so the stream is playable and the hang-up follows the client being served.

## What would settle the rest

- The same camera opened from an Android phone, to learn whether it is the iOS app alone.
- Whether the same household's relay plays when the camera is set to H.264, if it offers the choice.

## Where the work lands

- **Built, awaiting a phone:** an H.265 camera's relay URL names the Homey's LAN address
  (`playUrl()` in `lib/camera-device.ts`), so the viewer's direct fallback can reach it. The cost is an
  unauthenticated camera stream on the LAN behind an unguessable path, and it helps only a viewer on
  the home network. H.264 was left on loopback at first; see below. In a diagnostics report,
  `a player connected (raw, from the network)` is the fallback arriving; its absence after the proxy
  hangs up means the hypothesis above is wrong.
- Ask Athom what the proxy accepts from `createVideoOther`, and whether H.265 is expected to pass.

## H.264 has the same fallback (2026-12-28)

A v0.30.5 household (iPhone, iOS 26, HomeBase 3) got the same error for an H.264 camera on the RTSP path:
*"player is unable to open the MRL 'http/h264://127.0.0.1:<port>/<path>'"*. It comes and goes, on more than
one camera, while the app was sending pictures without a gap. So the proxy fails a viewer for reasons other
than the codec. Why it does is not known. In both logged sessions the player left after 30.5 s, which is
how long a WebRTC connection that never came up lasts by default; that is a lead, not a finding.

- `playUrl()` now names the LAN address for every codec, on both the relay and the RTSP path
  (`lib/raw-video.ts`), and gives loopback when the app cannot reach itself on that address.
- The phone's own request opens a second RTSP session beside the proxy's. Whether every HomeBase allows two
  is not measured.
- It does not help a viewer away from home, or a player that connects but stays black.
- In a report, `player connected from the network` is the fallback arriving. Lines from builds before this
  one say that for the proxy too, when it used the LAN address.
