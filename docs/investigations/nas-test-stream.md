# Where does the vendor app get a camera's RTSP URL?

**Where the work lands:** [`eufy-sdk`](https://github.com/mega-yfue/eufy-sdk). This app already ships
RTSP without it; the SDK is where a proper answer belongs.

**Status:** unanswered, and worth answering — it would delete the one guess in this app's RTSP path.

---

## The gap

`dev.rtsp()` publishes a camera's stream (`publish`, `withdraw`, `requireAuth` — all verified writes
on both topologies). It does not report **where** the device then serves. The SDK's own docs keep
referring to "the device-reported URL, which embeds the credentials" as the thing you verify storage
against, which strongly implies one exists — but nothing reads it.

So `lib/rtsp.ts` in this app assembles the URL instead:

| Part | Where it comes from | Confidence |
| --- | --- | --- |
| host | `freshestLanIp()` on the **station's** cloud record | good — timestamped param IP, falls back to `ip_addr` |
| port | 554 | the vendor app offers no way to change it |
| credentials | minted here, written with `requireAuth()` | verified write |
| **path** | **a candidate list, confirmed with a live `DESCRIBE`** | **this is the guess** |

The path is the weak link. `discoverPath()` never ships one the device has not answered `200` or
`401` on, so a wrong candidate costs a failed probe rather than a broken stream — but a camera whose
path is not in the list gets no RTSP at all, and RTSP is the only live path, so it has no live video. A
device-reported URL would remove the list, the probe, and that failure mode together.

## The lead

`CMD_NAS_TEST_STREAM` (1146, app `NAS_TEST_STREAM`) sits directly beside the publish switch:

```
CMD_NAS_STREAM_SWITHC: 1145   ← publish on/off, verified
CMD_NAS_TEST_STREAM:   1146   ← read-only in the dictionary, observed on T8442
```

The param dictionary has it as `nasTestStream`, `type: "bool"`, `writable: false`, observed on one
model. "Test the stream" is exactly the name a vendor gives the call whose answer is *here is the
URL, go try it* — and a bool that is never written but is observed is the shape of something whose
real payload the dictionary has not seen.

Note the third-party-client rule from `eufy-sdk/AGENTS.md` before going further: another client's
property name may be credited as **provenance for a label, never authority for behaviour**. If an
older client has a `DeviceRTSPStreamUrl`, that is a hint about where to look. It is not evidence, and
it does not get to define the frame.

## How to answer it

### 1. Capture the vendor app enabling RTSP — this is the evidence

Capture a session that contains, with pauses so the frames separate:

1. open the camera's settings and let them settle
2. turn the **RTSP / NAS stream** switch **on**
3. wait for the app to display the URL it shows the user
4. change the authentication mode, so the URL is re-issued
5. turn the switch **off**

Then look for:

- what the app sends **after** 1145 — is 1146 sent at all, and in what wrapper (`1350` `SET_PAYLOAD`,
  `1700` control, or bare)?
- **what comes back**: a JSON body carrying a URL or a host, a bare int32 result, or nothing — and
  whether the URL the app *displays* ever appeared on the wire at all
- if it did not: where the app got it. A URL assembled client-side from the record's IP would mean
  the app is doing exactly what this repo does, and that is a real answer — it closes the question
  and justifies the candidate list staying.

### 2. Probe from a script — exploration only, never evidence

```ts
const reply = await eufy.p2pQuery(sn, 1146, { timeoutMs: 15_000 });
```

Log every frame including the numeric result code, which is the signal when nothing else comes back.
A P2P write is fire-and-forget: a wrong frame looks exactly like a right one, so use the probe to
decide whether the capture is worth doing, not to skip it.

### 3. Land it in the SDK

If it is real, it becomes a read on the `rtsp` capability — a `streamUrl` property or a
`describeStream()` method beside `publish`/`withdraw` — carrying the wire id, the model and the date
it was confirmed on. Then this app deletes `CANDIDATE_PATHS` and `discoverPath`, and asks the device.

## Rules that apply to whatever you write down

From `eufy-sdk/AGENTS.md`, and they are not optional:

- **No real device data anywhere** — not in code, tests, docs, or commit messages. Serials (`T####…`),
  the P2P device id (treat it as a credential), account and user ids, device names, LAN/WAN IPs, key
  material, capture files. Redact to synthetic placeholders. Grep the diff before committing. RTSP
  credentials read off a real device are secrets like any other.
- **Older third-party eufy clients are wrong for this protocol.** A borrowed *name* may be credited as
  provenance for a label, never as authority for behaviour.
- **The SDK is consumer-agnostic** — no naming Homey or its stack in that repository;
  `guard:consumer-agnostic` enforces it in CI. That is why this brief lives here and the code lands
  there.

## Hardware verdict (2026-09-02): the live URL read works — RTSP is proven end to end

The SDK now READS the device's live RTSP URL over P2P (`readReportedRtspUrl`: the publish switch
`CMD_NAS_SWITCH` provokes the station to push a data frame carrying `rtsp://user:pass@host/path` with
the credentials it currently enforces), and this app adopts it verbatim — enable the switch only if
off, verify the DESCRIBE authenticates with the embedded pair, hand the URL to the player. Confirmed
on a **standalone camera**: switch → live URL read → authenticated DESCRIBE → picture. The credential
mismatch that blocked earlier attempts is gone because the app no longer sets credentials at all; it
reads the device's own, so a NAS/NVR consuming the same stream is never disturbed.

**Attached cameras on a HomeBase 3 did NOT serve**, on firmware current at the date above. This
matches the "one attached camera at a time" caveat and a run of community reports of HB3 attached-cam
RTSP being broken/flaky — the station's RTSP server for attached channels is the weak spot, upstream
of anything a consumer can do. RTSP is the app's only live path, so a camera whose RTSP will not serve
has no live video until the firmware is fixed. Re-test attached-cam RTSP after HomeBase firmware
updates rather than adding workarounds.

**Update (2026-12-29): a later HomeBase 3 firmware turned RTSP on**, and the app has since played attached
cameras from it (`docs/plan/04-media.md`). Which firmware version, and whether every camera model is
served, is not recorded.
