# Which command makes a camera produce a JPEG? (`CMD_SNAPSHOT` 1028 → `APP_CMD_GET_HD_SNAPSHOT` 6249)

**Where the work lands:** [`eufy-sdk`](https://github.com/mega-yfue/eufy-sdk). Nothing in this repo
changes until the SDK exposes something; this file is here because the context is here.

**Status: closed. The command question is negative, and the stored-still alternative is superseded by
the child-process decode, which is where the effort went.** Nothing below is refuted — the station
does write a per-event still, and the two facts blocking a fetch of it are still just one run away —
but a decoder-free image was only ever worth having because decoding was expensive, and a child
`ffmpeg` costs this process about a megabyte. A second path to the same picture is not worth carrying
while the first is live; reopen this if that changes — a camera-side JPEG would still be the only
route on a host that can spawn nothing.

The findings stay because the wire facts are durable and were expensive to get: what 1028, 6247 and
6249 do, how a result code reads, and how the two attribution traps below were sprung.

1028 and `6247` are refused outright; `6249` is known to the station and produces nothing observable
anywhere. No command here makes a camera take a picture. **The station does already store one,
though:** it writes a per-event still to a path, and `requestImage` (1308) returns it as plain JPEG —
decoder-free, no live pull, no arena block. See *What it proves anyway*. 1028 is answered `-108` in every
configuration reachable from this SDK, and the reason turned up in the app rather than on the wire — its
own command enum has no 1028 in it. The same enum names 6249, and the station **knows it** — `result 0`
in tens of milliseconds, against `-108` seconds later for every id it does not know. But no file
follows it: not on the wire, not in the station's own event table, not in the cloud record. The
reading that now fits best is that it asks for a high-resolution frame **in the stream** rather than
for a stored image, which would mean a camera-side JPEG does not exist on this family. See *The id was wrong, and the app said so*. Still the highest-value question in this repo —
see *Why it is worth an afternoon*, which has grown a second and much stronger reason since it was
written.

A probe exists, in the **`mega_preview`** playground rather than in this repo:
`scripts/control/cmd-snapshot-probe.mjs` sends an id every documented way against a real account, watches
the session's `image` event, and prints every control frame that came back — with send-relative timing,
result codes, and memory either side. It defaults to `6249, 6453, 1028`; the PTZ preset route is left out
because it overwrites a user's preset slot. It sends nothing without `--send`.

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
| Homey Pro 2019 / 2023 | an `ffmpeg` child: every profile of **H.264 and H.265**. ~1 MB per capture, because a child's memory is not charged to the app |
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

## What the probe found (2026-09-06) — 1028 is refused in every configuration

`mega_preview`'s `scripts/control/cmd-snapshot-probe.mjs`, against two real cameras, cold and with a
live stream running. Every send of 1028 was answered **`-108`**:

| Device | Session | Wrapper | Level | Result |
| --- | --- | --- | --- | --- |
| standalone | cold | `CONTROL_PAYLOAD` 1700 | 1 | no reply at all |
| standalone | cold | `SET_PAYLOAD` 1350 | 2 | never sent — no level-2 key |
| HomeBase-attached | cold | 1700 | 2 | **-108** |
| HomeBase-attached | cold | 1350 | 2 | **-108** |
| HomeBase-attached | **live, frames flowing** | 1700 | 2 | **-108** (×2) |
| HomeBase-attached | **live, frames flowing** | 1350 | 2 | **-108** |

`-108` arrives as `94ffffff` — int32 LE at offset 0 of a 132-byte plaintext reply, the same shape as
the documented `-104` (`98ffffff`). A success on that channel is `0`, and one does appear during a live
run — as the stream's own keepalive ACK, not as an answer to 1028. See the note below; it cost two
wrong readings before the instrument could tell them apart.

**The verdict.** 1028 is not a snapshot trigger this SDK can use. Not cold, not during an active media
session, on neither wrapper, at neither encryption level, on neither topology. Combined with the
behaviour of the vendor app — **its snapshot button exists only while you are watching the stream** —
the third possibility this brief always took seriously is now the one the evidence points at: the app
grabs a frame from the live decoder it already has running, in the phone's hardware, and never sends
1028 at all. 1028 is left over from the SD-card/recording block its neighbours belong to.

**What would still change that,** and it is the only thing left: a capture of the app taking a
snapshot. The question is now narrow enough to answer in minutes — does ANY P2P command go out when
that button is pressed? If nothing does, this brief can be closed for good.

## The id was wrong, and the app said so (2026-09-08)

The capture above is not available — the rooted-Android work was another developer's — so the same
question was put to the app **statically** instead, and it answered immediately.
`mega_preview/scripts/data/app_param_names.json`, extracted from the decompiled V6 app, **has no entry
for 1028 at all**: it runs `1027`, then `1029`. The app does not know the id. That is why every send is
`-108`, and it retires the "what arguments does 1028 want" question — there are none, because the app
never sends it.

The same file names two ids that are exactly the thing being looked for, and **neither is known to this
SDK**:

```
6249  APP_CMD_GET_HD_SNAPSHOT
6453  APP_CMD_SET_SNAPSHOT
```

`6xxx` is the app-command family the SDK already reaches with these wrappers — PTZ (`6030`), privacy
(`6250`), preset-pic (`6097`). So they are askable today, and the probe now defaults to
`6249, 6453, 1028`, keeping 1028 as the control.

### The first 6249 run, read before the clock was added

Against a HomeBase-attached camera with a live stream open:

| Attempt | Wrapper | Result |
| --- | --- | --- |
| `p2pQuery(6249)` | 1350 | **`result 0`** (×2) — and **no image** |
| `routeControlRaw(1700/6249)` | 1700 | no control frames at all (245 media frames flowing) |
| `p2pControlQuery(6249)` | 1700 | `-108` |
| `6453` | both | `-108` |
| `1028` | both | `-108` — the control, behaving as before |

**Read cautiously**, because a `result 0` on 1350 during a live stream is precisely the reading this
probe got wrong once already: `LiveStream` re-sends its media start every `keepAliveMs` (8 s), each a
1350 whose ACK is `result 0`, and `p2pQuery` sends on 1350 too. The wrapper check that catches a
1700-vs-1350 mix-up is blind to this one. So the probe was given send-relative timestamps, and the
re-run answered it.

### Latency reads a result, and it says 6249 is accepted (2026-09-08)

Same camera, same live session, every frame now stamped with its offset from the send:

| Attempt | Result | Offset from send |
| --- | --- | --- |
| `p2pQuery(6249)` | **`0`** | **`+14 ms`**, then `0` again at `+14013 ms` |
| `p2pControlQuery(6249)` | `-108` | `+2238 ms`, `+12466 ms` |
| `p2pQuery(6453)` | `-108` | `+11908 ms` |
| `p2pControlQuery(6453)` | `-108` | `+4171 ms`, `+14319 ms` |
| `p2pQuery(1028)` | `-108` | `+12112 ms` |
| `p2pControlQuery(1028)` | `-108` | `+3414 ms`, `+13597 ms` |

**Fourteen milliseconds.** A keepalive on an 8 s cadence lands inside a 14 ms window about twice in a
thousand tries, and the 8 s baseline window with nothing sent contained no 1350 frame at all — the
keepalive is not producing ACKs the probe can see. That `0` is 6249's own.

The rest of the table is a second, independent signal that was there all along and unreadable without
the clock: **a refusal is slow and an acceptance is instant.** Every `-108` came back seconds after its
send, which is a station dispatcher giving up on an id it does not have rather than answering. The 1700
path also retransmits, so one send draws a *pair* of `-108`s about 10 s apart — which is why the earlier
runs kept reporting two rejections per attempt.

Two more things the table says:

- **6249 is a `SET_PAYLOAD` command.** Over 1700 it is refused like any unknown id; only the 1350
  wrapper accepts it. That matches its 6xxx siblings — PTZ, privacy, preset-pic all go the same way.
- **6453 and 1028 are finished.** Both refused on both wrappers, in the same session, on the same
  clock. 1028 was the control and behaved as one.

### The cold run: no stream needed, and the 6246 lead is dead (2026-09-08)

```
node scripts/control/cmd-snapshot-probe.mjs <sn> --send --cmd 6249
```

| Attempt | Result | Frames in the window |
| --- | --- | --- |
| `routeControlRaw(1700/6249)` | — | none at all |
| `p2pControlQuery(6249)` | `-108` at `+2231 ms`, `+12435 ms` | 5 |
| `p2pQuery(6249)` | **`0` at `+50 ms`** | **1 — that ACK, and nothing else** |

**Acceptance is not session-scoped.** 6249 is ACKed with no stream open, no keepalive anywhere near it,
and one frame in the entire window. That is the answer that mattered for the app: the whole reason to
want a camera-side JPEG is to *not* open a live stream, and if 6249 had needed one it would have saved
the decoder but not the ~24 MB arena block the open costs. It does not need one.

**And it retracts the one lead the live runs produced.** Both of them showed
`NOTIFY_PAYLOAD {"cmd":6246,"payload":{"num":0}}` about 14 s after the send — an id nobody sent, and
one the app's own enum does not have (6245, then 6247 `APP_CMD_GET_OOV_PIC`), which looked very much
like an answer arriving under a name `p2pQuery`'s matcher would discard. It is not: it appeared in both
live runs and **not once cold**, while 6249 is accepted cold. It cannot be 6249's reply; it is stream
background. The second `result 0` at ~14 s in the live runs goes the same
way: keepalive, absent cold. Recorded rather than deleted, because a discarded hypothesis costs the next
reader the same afternoon it cost this one.

That was worth catching properly, so `p2pQuery` grew two options in the SDK — `replyCmd`, to match an
answer under a different id than the one sent, and `payload`, because the inner payload was hardcoded
`{}`. Neither changes its default behaviour.

The `--reply-cmd 6246` run could not have worked either way: the option was in the SDK source and not in
the built `dist`, and an older build accepts an unknown option and silently drops it — which reads
exactly like "no reply", with the frame it was meant to catch sitting 400 ms before the timeout. The
probe now reads the built router for the option and refuses to run rather than report a silence it
manufactured itself.

### Where it stands: acknowledged, and then nothing

6249 is accepted, instantly, cold, on 1350 — and **nothing follows on the wire at all.** No image, no
1308, no notify, no second frame. Three ways that can be true, and the probe tests all three — the
first is now answered, and the answer is no:

1. **The command wants arguments the empty payload does not carry.** The inner payload was hardcoded
   `{}` until `p2pQuery` grew `opts.payload`. A station ACKs a well-formed envelope carrying an id it
   knows; whether it can *act* on it is a separate question, and an argument-less "GET HD SNAPSHOT" is
   a plausible thing to acknowledge and drop.

   The shapes are not a guess. `mega_preview/scripts/data/command_schema.json` is the v6 app's own
   write-schema, carved from its Hermes bundle, and every `SET_PAYLOAD` control in it carries its
   arguments under `params`. Tallying those field names across the file gives `value` 13, `enable` 5,
   `type` 3, `switch` 3, `channel` 3 — and the `channel` ones are the **per-camera** commands behind a
   HomeBase (`dev_reboot` sends `{value:1, channel:device_channel}`, `ai_detect_type` the same). 6249
   is a per-camera command on a HomeBase-attached device that the station ACKs and drops, which is what
   a station that knows the command but not *which camera* would do.

   ```
   node scripts/control/cmd-snapshot-probe.mjs <sn> --send --cmd 6249 --sweep
   ```

   `--sweep` tries `{}`, `{channel}`, `{value:0}`, `{value:0,channel}`, `{quality:0,channel}` — `{}`
   first as the control, so a run where every candidate behaves exactly like `{}` reads as "measured
   nothing" rather than as an answer.

   **It came back flat (2026-09-08).** All five drew the same instant `result 0` — `+9`, `+17`, `+14`,
   `+12 ms` — and the same nothing afterwards, with the cloud record unmoved every time.

   That is a null result on the payload, and it narrows what the ACK means. **The station does not
   inspect the payload before answering `0`**, so that `0` is "a well-formed 1350 carrying an id I know
   arrived", not "I will take a picture". The id being known still stands — 6453 and 1028 on the same
   wrapper, same session, answer `-108` — but *accepted* has to be read narrowly from here, and
   guessing further field names is not a plan.

2. **It is stored on the station, and nothing announces it.** The one place neither the wire window nor
   the cloud record can see is the station's own database — the tables `P2PSession.queryDatabase`
   reads over P2P, the same path the face roster uses. `history_record_info` is where a stored still
   would appear, and a row with a file path is one `requestImage` away from a JPEG.

   ```
   node scripts/control/cmd-snapshot-probe.mjs <sn> --send --cmd 6249 --db
   ```

   Reads the table either side of every send and reports rows that were not there before. `--db-table`
   tries another name; the table list in `p2p-session.ts` names `familiar_faces`, `person_basic_info`,
   `event_person_list` and `history_record_info`.

3. **The still goes to the cloud and never crosses P2P.** This is what an ACK-then-silence looks like
   from the wire, and it fits the vendor app: a phone that can already decode the live stream in
   hardware has no reason to want a JPEG pushed over P2P, but an app that shows a *thumbnail* in an
   event list does want one uploaded. `getDevices()` re-queries the gateway on every call, so the probe
   now diffs the device's cloud record either side of every send and prints what changed. On by default
   with `--send`; `--no-cloud` turns it off.

Run `npm run sdk:build` first — the payload and table options need the SDK change. Hypothesis 1 is
closed: the sweep was flat. If a cloud field moves, the still is fetchable over HTTPS and the P2P
question is finished; if a station row appears, `requestImage` fetches it. If neither moves anything,
the remaining lead is `6247 APP_CMD_GET_OOV_PIC` — a picture-getter sitting two ids below this one in
the app's own enum, and untested.

### All three places a file could be are empty (2026-09-08)

`--db` reads the station's own `history_record_info` over P2P — 137 KB, 254 rows, and the row schema
(`automation_id`, `cloud_path`, `device_sn`, `device_type`) confirms it is the event table. Read as a
baseline and again after every send:

| | `p2pQuery(6249)` |
| --- | --- |
| wire | `result 0` at `+79 ms`, **one frame in the window** — that ACK |
| station DB | **unchanged** |
| cloud record | **unchanged** |
| image event | none |

So **6249 produces no file anywhere this can look.** Hypotheses 1, 2 and 3 are all closed.

Two instrument fixes were needed before that could be believed, and both are worth keeping. The table
read is itself a 1350 send, ACKed `result 0` — so the probe was injecting the exact signal it
measures, arriving after its window was drained and opening the next one. A reply cannot precede its
send, so a frame earlier than `t0` is background by construction now, and the reads' own traffic is
drained and counted. (The channel separates them too: the DB ACK is `ch 255`, 6249's is `ch 0`.) The
probe was also printing a `CMD_DATABASE` row verbatim — account id and every serial in the table — so
it redacts on the way out.

### What 6249 probably is, now that a file is ruled out

**It may never have been making a file.** A phone decodes the live stream in hardware, so the only
thing the vendor app's snapshot button needs from the camera is a better *frame* — and
`APP_CMD_GET_HD_SNAPSHOT` reads that way once a stored still is excluded. It also explains the shape of
every run: an id the station knows, acknowledged in tens of milliseconds, doing nothing whatever when
there is no stream open for it to act on.

The probe now tests it. Under `--live` it records the geometry and keyframe count in every attempt
window against the baseline the stream opened with, and flags a size that was not there before:

```
node scripts/control/cmd-snapshot-probe.mjs <sn> --send --live --cmd 6249
```

**It did not happen (2026-09-08).** Stream open at `1920x1080 h264`; every attempt window — 270, 420
and 141 frames, 9/14/5 keyframes — reported the same `1920x1080 h264`, and no geometry appeared that
was not in the baseline. 6249 does not change the stream.

**That test is weaker than it looks, though, and the weakness is the camera.** This one streams
1080p, which may already be its maximum — a command asking for a higher-resolution frame would have
nothing to raise, and would look exactly like this. The run discriminates only on a camera streaming
*below* its sensor's best. Until one of those is tried, "6249 raises the stream" is unproven rather
than refuted.

(The `6246` notify showed up again at `+6532 ms`, two milliseconds after a second 1350 `result 0` —
consistent with the earlier reading that it rides the stream's keepalive, not 6249. It appears only
with a stream open, and 6249 is ACKed identically without one.)

**If 6249 is not a stored still, this brief's premise fails.** A camera-side JPEG does not exist on this
family, the chain stays "live stream → decoder", and the memory arithmetic does not
improve — the ~24 MB arena block for the stream open is still charged, and the decoder floor with it.
That is a real answer and it should be written up as one rather than chased further.

### 6247 is refused — but the run found the thing this brief was looking for

`--cmd 6247 --db`, live: `routeControlRaw` drew nothing, `p2pControlQuery` `-108`, **`p2pQuery` `-108`**.
`APP_CMD_GET_OOV_PIC` is not a command this station accepts. That closes the last id.

And then a new row appeared in `history_record_info` during that same window:

```
db NEW: file:/zx/hdd_data0/Camera04/YYYYMM/…/snapshort.jpg, id:…261, id:…262
```

**It is not 6247's.** The attempt it appeared in was *rejected*, and the same window carried
`NOTIFY_PAYLOAD {"cmd":2037, …"event_type":3102, "channel":4, "name":"Deurbel"…}` — a real doorbell
event on **channel 4**, which is the `Camera04` in that path. The probed camera is channel 0. Real
motion, the station's own event recording, arriving mid-probe.

That is the most seductive attribution trap this investigation has produced — a file literally named
`snapshort.jpg` landing in the window of a command called "get picture" — and it is background. The
probe now fetches every new row's file over 1308 and prints the channel from its path, flagging one
that is not the probed camera's.

### What it proves anyway, and it is the useful finding

**The station writes a per-event still to a path, and `requestImage` (1308) returns it as plain JPEG.**
That is a decoder-free image on this hardware, arrived at from the other direction: not a command that
makes a picture on demand, but a picture the station already made, fetchable by path with no live pull,
no decoder, and no ~24 MB arena block.

For a Homey camera image that may be the whole feature. It is what the vendor app shows in its event
list, and the SDK already has both halves — `queryDatabase("history_record_info")` to find the newest
row for a channel, `requestImage(path)` to fetch it. What it is *not* is a live view: the image is as
recent as the last event, not as recent as now.

**This is worth an implementation, and it is a different one from the brief's.** The next questions
are all cheap and answerable from the tables: does a row exist per camera or only per *event* (a
camera that never triggers has no still), how far back does the table go, and how large are the JPEGs.

**Superseded (2026-09-09), and not attempted.** The effort went to the child-process decode instead.
What follows is what a later attempt would have to answer first, kept so reopening this costs nothing.

The implementation would be a typed SDK operation — query the table, take the newest row for the
channel, fetch its path, hand back the bytes — and two of its four steps rest on facts nothing in the
SDK holds:

1. **The `history_record_info` row schema is unknown here.** The SDK names the table and nothing
   else: no row type, no field carrying the path. `cover_path` exists in the push types, which is a
   different payload. Picking a field name would be guessing a protocol fact, which is the one thing
   the SDK's rules forbid outright.
2. **1308 has never been observed returning bytes.** `requestImage`'s own JSDoc still says the send
   path needs live-device validation, and this brief lists "how large are the JPEGs" as open — so the
   headline above rests on a path *appearing in a row*, not on an image arriving. The `image` event
   that would carry it is implemented and unexercised.

Both would be answered by one observation-only run against a real station, and neither can be
answered from a checkout. An adapter derived from a guessed row schema would fail on the first device
and look like a device fault rather than an invention, so nothing is written ahead of that run. The
`commandResult` fix above is what would make it readable, and it was written anyway — it is not
specific to this path.

### What is left, and what it is worth

One shot remains on the *command* question, and it is optional:

- **6249 against a camera that streams below its maximum** — the only configuration where the
  raise-the-stream hypothesis can fail or hold. Worth one run, and only for completeness: the stored-
  still path above does not need it.

Beyond that, stop asking a camera to take a picture. Six runs have established that the station knows 6249, answers it in tens of
milliseconds, and produces nothing observable in any of the four places a result could appear. That is
an answer. The premise of this brief — that a camera-side JPEG exists and would delete the decoder —
is not supported by anything measured here, and the app's memory problem does not have a solution
waiting at the end of it.

**A different answer turned up after this closed and did not survive either.** Homey Pro runs
**go2rtc**, whose API an app *can* reach — it lists our stream by name — but `/api/frame.jpeg` answers
`500 exec: "ffmpeg"`: rendering a still shells out through the `exec` module Homey deliberately
excludes. See [go2rtc-frame.md](./go2rtc-frame.md). Recorded because it is the obvious next idea and
worth someone finding the measurement instead of repeating the work.

**Where the effort should otherwise go** is the cost of the path that does work: the ~24 MB arena block
charged by opening a live stream (`malloc-arenas.md`), the decoder floor, and the 37 MB SDK barrel
(`sdk-import-cost.md`) — which is measured, reproducible, and entirely inside this repo's control.

### Two things worth keeping, neither about 1028

- **A 1700 reply carries its result exactly as a 1350 one does, and `P2PSession` emitted
  `commandResult` for 1350 only.** So every control write over 1700 got an answer the SDK decoded and
  dropped, which is why three clean rejections read as silence for two runs. **Fix written, in review
  as [eufy-sdk#130](https://github.com/mega-yfue/eufy-sdk/pull/130)** — both wrappers surface the
  result there, and the body must be exactly four bytes, since a frame the decrypt could not open is
  otherwise read as a code the station never sent. That is the prerequisite for validating 1308
  below: without it a `requestImage` the station refuses is indistinguishable from one it never
  answered.
- **`-108` and `0` are now known points on that scale**, alongside the documented `-104`. Any future
  reverser of a new command id gets them for free.

### How this went wrong twice, because the method is the lasting part

Both errors were attribution, and both looked like results:

1. **The reply was filtered out.** The listener kept only frames whose `cmd` echoed 1028 or 1308 — but
   the reply shape was the unknown being probed. Two runs reported silence that was never silence.
2. **A reply was credited to the wrong command.** With a live stream open, `LiveStream` re-sends its
   media start every `keepAliveMs`, each a 1350 whose ACK is `result 0`. Read next to a 1700 send, that
   `0` looked like 1028 being accepted during a session — the opposite of what its own 1700 reply said.

The probe now takes a **baseline window with nothing sent** before each camera, and counts a reply as an
attempt's own only when it returns on the wrapper that attempt sent. Both are cheap, and either would
have caught the error that made it necessary.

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

Then the chain skips the decoder entirely. What that saves is smaller than it was when this was
written: the in-process decoder it would have replaced peaked around 57 MB of heap-plus-external on a
host with a hard limit, and the child `ffmpeg` that replaced *it* costs about 1 MB. What is left is
coverage on hosts that spawn nothing — Homey Cloud — and a picture without opening a stream at all.

## Rules that apply to whatever you write down

From `eufy-sdk/AGENTS.md`, and they are not optional:

- **No real device data anywhere** — not in code, tests, docs, or commit messages. Serials (`T####…`),
  the P2P device id (treat it as a credential), account and user ids, device names, LAN/WAN IPs, key
  material, capture files. Redact to synthetic placeholders. Grep the diff before committing.
- **Older third-party eufy clients are wrong for this protocol.** A borrowed *name* may be credited as
  provenance for a label, never as authority for behaviour.
- **The SDK is consumer-agnostic** — no naming Homey or its stack in that repository; `guard:consumer-agnostic`
  enforces it in CI. That is why this brief lives here and the code lands there.
