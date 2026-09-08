# Does `CMD_SNAPSHOT` (1028) make a camera produce a JPEG?

**Where the work lands:** [`eufy-sdk`](https://github.com/mega-yfue/eufy-sdk). Nothing in this repo
changes until the SDK exposes something; this file is here because the context is here.

**Status:** **probed — the station answers 1028 with `-108`, reproducibly, and gives nothing else.**
Not the end of the question; see *What the probe found* below for what that does and does not settle.
Still the highest-value question in this repo — see *Why it is worth an
afternoon*, which has grown a second and much stronger reason since it was written.

A probe exists, in the **`mega_preview`** playground rather than in this repo: `probe-cmd-snapshot.ts`
sends 1028 both documented ways against a real account, watches the session's `image` event, and prints
what came back per camera with memory either side. It probes 1028 only; the PTZ preset route is left out
because it overwrites a user's preset slot. Run it first — it costs one command and tells you whether the
capture below is worth an afternoon.

It lives there and not here on purpose. It sends a command whose frame shape is unverified, which is the
opposite of what belongs in an app that ships; `tools/` in this repo is for things that run the app's own
code (`probe-snapshot.ts` runs `lib/snapshot.ts`, which is the point of it), and this runs nothing of the
app's at all.

---

## Why it is worth an afternoon

> **The reason has changed since this was written, and got stronger.** The original case was decode cost:
> every route to a still decodes H.264 on the host, and that is expensive. It has since been measured that
> the DECODE IS NOT THE DOMINANT COST on a Homey Pro. A capture must open a live P2P stream to read the
> stream's profile before it can decode anything, and that open takes a **~24 MB glibc arena block that is
> never returned** — charged even when the profile is then refused and nothing is decoded at all
> (`malloc-arenas.md`, third reproduction). The app idles at 125 MB against a 150 MB warning, so a handful
> of cameras' first snapshot attempts is enough to end it.
>
> A camera-side JPEG needs no live pull, no decoder and no threadpool crypto beyond the one command. It is
> no longer the elegant answer to a cost problem — it is the only route to a snapshot that fits on the
> hardware most users have.

Every way of turning a camera's video into a still decodes H.264 **on the host**, and that is the
expensive part — not the parsing, which is a hundred lines, but the entropy decode, inverse
transform, intra prediction and deblocking behind it. It is why the options are a 60 MB native binary
per architecture, or a wasm build that costs +74 MB resident, and why neither works everywhere:

| | Today |
| --- | --- |
| Homey Pro 2019 / 2023 | in-process decoders: **H.265** and **H.264 Baseline**. Main and High have no snapshot. ~57 MB peak per 1080p capture |
| Self-hosted, any hardware | the same. The app spawns no binary anywhere, by design |
| Homey Cloud | the same. No exec, ever |

A camera-side JPEG needs **no decoder on any of them**. It would delete the bundled binaries, the
`PATH` dependency, and the Homey Cloud gap in one go.

**And the camera can already do it.** This is not a hope — the SDK proves it. `PTZ_PRESET_PIC` (6097)
tells a pan-tilt camera to capture its *current frame* as a preset thumbnail, and `preset().image(id)`
fetches it back as base64 JPEG (`src/model/capabilities/ptz.ts`, `presetPicCommand` /
`parsePresetImage`). There is a JPEG encoder in the camera. What is missing is a general way to ask it
for a still without hijacking a preset slot.

## What is known

`CMD_SNAPSHOT` sits in `src/transport/p2p/commands.ts` and **has never been sent by this SDK** — it is
one of 413 catalogued ids out of 513 that exist only as decompiled constants from the vendor app. The
id is real; nothing else about it is.

Its neighbours place it in the SD-card / recording block, which matters for the hypotheses below:

```
CMD_RECORD_IMG: 1021        CMD_RECORD_IMG_STOP: 1022    CMD_DOWNLOAD_VIDEO: 1024
CMD_RECORD_VIEW: 1025       CMD_DELLETE_RECORD: 1027     CMD_SNAPSHOT: 1028
CMD_FORMAT_SD: 1029
```

Two pieces of existing machinery you will need:

- **`CMD_DATABASE_IMAGE` (1308)** — `P2PSession.requestImage(filePath)` asks the station for a stored
  image by path, and the session decodes the reply and emits an `image` event carrying **plain JPEG**
  (`src/transport/p2p/p2p-session.ts`). Already implemented; marked as needing live validation.
- **The numeric result code.** A `CMD_SET_PAYLOAD` reply with no JSON body is an int32 result for the
  command just sent, and a negative value is a failure — `-104` is file-not-found. That is how you
  tell *accepted* from *rejected* without seeing an image at all.

## What the probe found (2026-09-06)

`mega_preview`'s `scripts/control/cmd-snapshot-probe.mjs`, against two real cameras. What came back:

| Device | Path | Result |
| --- | --- | --- |
| standalone camera | `CONTROL_PAYLOAD` 1700 → 1028, level 1 | no reply, no frames at all |
| standalone camera | `SET_PAYLOAD` 1350 → 1028 | never sent — `level-2 key not ready` |
| HomeBase-attached camera | `CONTROL_PAYLOAD` 1700 → 1028 | **result `-108`** (twice) |
| HomeBase-attached camera | `SET_PAYLOAD` 1350 → 1028 | **result `-108`** |

`-108` arrives as `94ffffff` — an int32 LE in a 132-byte plaintext reply, the same shape and offset as
the documented `-104` (`98ffffff`, file-not-found). Three sends, three rejections, both wrappers.

**What that settles.** The id is not inert on a HomeBase-attached device: the station parses it far
enough to reject it with a specific code rather than dropping it. And an empty payload (`{}`, and
`{value: 0}`) is not what it wants. Whatever 1028 is, it is not a bare "take a picture now" trigger.

**What it does not.** `-108` is undocumented — the only negative code either repo records is `-104`.
Two readings remain and this cannot separate them: 1028 is unsupported on this firmware, or it is
supported and rejecting the arguments. A payload has to come from the capture, not from guessing; the
workshop's rule holds here exactly as written — a probe is exploration, never evidence.

**A side finding worth keeping.** The 1700 reply carries its result the same way the 1350 one does, and
`P2PSession` emits `commandResult` for 1350 only. So every control write over 1700 has been getting an
answer this SDK discards. That is not this brief's problem, but it is a real gap and the probe now
decodes the code off the frame rather than waiting for an event that never comes.

**The standalone camera's total silence is a second question.** Same command, same level-1 wrapper,
and not even a rejection — so either its firmware differs or level 1 reaches a different handler.

## Two hypotheses

1. **1028 replies with the image**, the way 1308 does. Then the whole feature is one command plus the
   existing `image` decode.
2. **1028 writes a still to storage** and something else fetches it — most likely `CMD_DATABASE_IMAGE`
   with a path the reply names. Its neighbours make this the more likely of the two.

There is a third possibility, and it should be taken seriously rather than discovered late: **the
vendor app may not use 1028 at all.** A phone decodes H.264 for free — `MediaCodec` on Android,
VideoToolbox on iOS, both hardware — so its snapshot button plausibly grabs a frame from the live
decoder locally and never asks the camera for anything. If the capture shows that, 1028 is a legacy
SD-recording feature and this line of enquiry is closed. **That is a good outcome too**: it is the
answer, and it stops anyone else spending an afternoon on it.

## How to answer it

### 1. Capture the vendor app taking a snapshot — this is the evidence

`AGENTS.md`: *"Ground every wire claim in evidence you can point at. A parameter id, a polarity or a
frame shape is valid only when it comes from the current app's own behaviour."* So the run that
matters is the real app, on a real camera, with its traffic captured — the same method behind every
verified wire in the SDK.

Capture a session that includes, in this order and with pauses between so the frames are separable:

1. open the live view and let it settle
2. press the snapshot / camera button **once**
3. wait, then press it again
4. leave live view

Then look for:

- **is 1028 sent at all?** If not, note what the app *did* do and stop — the question is answered.
- **if it is: what is in its payload?** This is now the specific thing the capture is for. The station
  rejects an empty one with `-108`, so the arguments are the missing piece rather than the id.
- if it is: the outer wrapper (`1350` `SET_PAYLOAD` vs `1700` control vs bare), the channel, and the
  exact JSON or binary body
- **what comes back**: an inline image, a path, a bare result code, or nothing
- whether a `1308` fetch follows, and where its `file` path came from

### 2. Probe from a script — exploration only, never evidence

Cheap, and it will tell you quickly whether the id is even accepted. `EufyMega` has escape hatches for
exactly this, both `@internal` and both documented as being for reversing:

```ts
// Send a raw control command under an outer wrapper (default 1700).
await eufy.routeControlRaw(sn, 1700, { commandType: 1028, data: { value: 0 } });

// Or send-and-await-a-reply, for a sub-command whose answer you want to see.
const reply = await eufy.p2pQuery(sn, 1028, { timeoutMs: 15_000 });
```

Attach to the session's `image` event first, so an inline JPEG is not missed, and log every frame —
including the result code, which is the signal when nothing else comes back.

**A probe that appears to work is not evidence.** A P2P write is fire-and-forget: a wrong frame looks
exactly like a right one, and the SDK's rule is that an unverified wire throws rather than ships. Use
the probe to decide whether the capture is worth doing, not to skip it.

### 3. Land it in the SDK

If it is real, it becomes a member on the `snapshot` capability — which exists today as
behaviour-only, with no properties, precisely so it has somewhere to go
(`src/model/capabilities/snapshot.ts`). It needs:

- the wire id and the evidence it was confirmed on, in the member's own doc — the byte-exact frame,
  the model, the date
- `provenance: "verified"`, and no `unverified` flag only once the capture backs it
- an `available` gate if it turns out to be family-specific
- a described action, so a caller can offer it without knowing the SDK

Then the chain becomes camera-side JPEG → the in-process decoders, and what it saves is no longer only
coverage. H.265 is decoded here now, so the gap it would close is narrower — H.264 Main and High — but the
cost it would delete is large and measured: a 1080p H.265 capture peaks around 57 MB of heap-plus-external
on a host with a hard limit. A camera-side JPEG needs none of it, on any platform.

## Rules that apply to whatever you write down

From `eufy-sdk/AGENTS.md`, and they are not optional:

- **No real device data anywhere** — not in code, tests, docs, or commit messages. Serials (`T####…`),
  the P2P device id (treat it as a credential), account and user ids, device names, LAN/WAN IPs, key
  material, capture files. Redact to synthetic placeholders. Grep the diff before committing.
- **Older third-party eufy clients are wrong for this protocol.** A borrowed *name* may be credited as
  provenance for a label, never as authority for behaviour.
- **The SDK is consumer-agnostic** — no naming Homey or its stack in that repository; `guard:consumer-agnostic`
  enforces it in CI. That is why this brief lives here and the code lands there.
