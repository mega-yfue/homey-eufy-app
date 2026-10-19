# 6 · Roadmap

Phases are gated on exit criteria, not dates. Each phase leaves the app installable and useful.

## Phase 0 — Verify the blockers · **done**

Both blockers were checked against `eufy-sdk`'s **`beta-0.1.0`** branch (the real source; `main` is
scaffold only) and neither survives.

| | Item | Outcome |
| --- | --- | --- |
| **B1** | Node 22 | **Not a blocker.** On Node 22.22.2: `npm ci`, `tsc --noEmit` and `npm run build` all clean; `vitest run` = 138 files / **2780 tests, all passing**; no Node 24-only APIs in `src/`. |
| **B2** | Snapshot without `ffmpeg` | **Superseded — there IS an `ffmpeg`, and it is the only decoder.** `snapshotStored()` is decoder-free by contract. The on-demand still is decoded in a CHILD PROCESS: a musl static build fetched once into `/userdata/bin`, one access unit piped in, a JPEG piped back. Measured, that costs this app ~1 MB a capture where the in-process decoders cost ~50 and did not fit under a Homey Pro's 150 MB cap — and it decodes every profile of both codecs, including the H.264 High/CABAC this fleet streams and neither of them could touch. The cost: Homey Cloud spawns nothing, so a Cloud install has no Snapshot image. See [04](./04-media.md) and [in-process-decoders.md](../investigations/in-process-decoders.md). |

Two follow-ups remain, neither gating:

- **Lower the SDK's `engines`** to `>=22`, or state why `24.5.0` is required. Filed
  consumer-agnostically — that repo's `guard:consumer-agnostic` fails CI on naming a host.
- **Publish `0.1.0`.** Until then the app depends on the branch (`file:` link locally, as
  `ha-eufy-sdk-bridge` already does with `file:../eufy-sdk`).

## Phase 1 — Skeleton and the first camera

- App scaffold under Homey Compose: `.homeycompose/app.json`, `app.js`, locales, store assets.
- `lib/session.js`: login, captcha, 2FA, reauth, persistence.
- Custom pair views: `login_eufy`, `captcha`, `2fa`.
- `lib/registry.js` and event fan-out.
- `lib/capability-map.js` and the build-time custom-capability generator in `tools/`.
- Driver `camera`, read paths only — no media, no writes.
- A stable `openudid`, generated once and persisted (see [02](./02-pairing-and-drivers.md)).

**Exit:** a camera pairs against a real account, reports battery, motion and its other read-only
properties, survives an app restart, and recovers from a session kicked by the phone app.

## Phase 2 — Security breadth

- Drivers `doorbell`, `station`, `sensor`, `lock`, `keypad`.
- Guard mode onto `homealarm_state`.
- Writable capabilities, gated on the SDK's verified-write flags.
- The full trigger set plus the generic any-detection trigger.

**Done so far:** the five drivers exist, guard mode maps to `homealarm_state`, writes are gated on the
SDK's verified-write flags, and the Flow trigger surface is generated from the SDK's own capability
events — 19 events, namespaced per tile because Homey requires Flow ids unique app-wide, plus a
generic "anything was detected" card carrying the kind as a token. A test proves every SDK event is
reachable from at least one tile, so the hand-written scope table cannot orphan one.

**Still open:** conditions and action cards, and the device-verified half of the exit criteria.

**Exit:** every device the old security app supports pairs and reports correctly, with the exception
of media. Verified against the old app's 37-model driver list as a coverage checklist — that list is
the closest thing to a device inventory that exists.

## Phase 3 — Media

- `lib/rtsp-video.ts`: publish eufy's own RTSP on demand, prove the URL, idle teardown.
- `setCameraVideo` via `createVideoRTSP()` on cameras that report the publish switch and where the app
  can reach the station on the LAN — see `04-media.md`.
- `lib/live-egress.ts` + `createVideoOther()` where that fails (a HomeBase 3 refuses TCP 554): the
  SDK's `camera().live()` frames re-served over loopback HTTP, lazy, shared and lossy so no video
  accumulates in the heap. **Verified on hardware** — an app may listen on a loopback port, and the
  frontend demuxes raw Annex-B with `demuxer: 'h264'` and no wrapper. Served as fMP4 now, so an H.265
  camera (behind a HomeBase S1 Pro) plays too; fMP4 in the player is unconfirmed on hardware. Opt-in per camera, because it is
  the only media path that costs this app memory.
- Event image and on-demand snapshot images.
- Detection alarms: every push detection latched into a capability, cleared on a per-device timer
  (`lib/detection.ts`), so a Flow condition and a dashboard can read what a trigger only announced.
- Concurrency cap and battery-camera stream budget.

**Exit: met on hardware.** Live video on a battery camera by both routes, a snapshot Flow action
returning an image token, and no runaway P2P session after a viewer closes the tab — the pull is
released the moment the last viewer goes, which is also what lets a sibling camera take the station's
one serving slot.

What the pass found, and is worth carrying forward: a battery camera's pull is budgeted (~45 s, then a
grace, then the SDK stops it) and the consumer must answer that question or a watched stream dies every
~55 s; a station serves ONE camera at a time, so the newest request has to take the channel; and the
RTSP publish switch outlives the app, so ownership of it has to be persisted or a camera publishes for
good. All three are in [04](./04-media.md).

## Phase 4 — The rest of the ecosystem

- Drivers `vacuum`, `mower`, `light`.
- `vacuumcleaner_state`, consumables, fan speed; room selection as an autocomplete Flow argument.

**Exit:** the Clean app's vacuum coverage is matched, and mowers and lights pair with capabilities
derived from their reported properties.

**Where it stands (2026-09-13).** The three drivers exist and the comparison against the Clean app has
been run — see [vacuum-vs-clean-app.md](../investigations/vacuum-vs-clean-app.md) for the card-by-card
table. Two of its four action cards are already matched (`suction`, and its control mode through
Homey's own `vacuumcleaner_state`), and the app-side half of the exit is done: three shapes of reading
were rendering on a tile with no Flow card at all — numbers, borrowed reads, read-only booleans — and
all three now have one, taking the vacuum tile from 9 triggers / 10 conditions to 15 / 63.

`action_scenes` is now matched, and beaten: eufy-sdk#164 published `startScene`, so this app offers
*Run a cleaning scene* with an autocomplete of the robot's OWN scene names read off its scene report,
where the Clean app fires ids 1–10 blind. It is withdrawn on the mower tile, which shares the clean-line
module but has no floor map to hold a scene.

So three of the Clean app's four action cards are matched and the exit line's "room selection as an
autocomplete Flow argument" is the last one open. `cleanRooms` exists in the SDK now and the map id is
on DP 180, but the ROOM list is not: a scene names the map its rooms belong to, not the rooms, so the
thing a person would pick from still has nowhere to come from. `action_clean_params` is unchanged and
needs writes the SDK declares read-only. See the investigation for both.

## Phase 5 — Finish

**Built:** the widgets, per-device settings, and all twelve locales the old
security app shipped. **Fifteen ship today** — guard mode; the robot vacuum, its cleaning scenes, its map
and the robot mower; the smart lock; light effects; a device overview, a battery report and entry sensors; a
recent-activity timeline and linked detections; a doorbell's voice responses; a camera snapshot and a
camera grid. An earlier camera widget was built
here too and is gone: camera images are Homey's own image widget, and keeping a second one meant a
snapshot path maintained for the dashboard alone. What it taught is below; the widget itself is not
in `widgets/`, and `app.ts` no longer registers a picker for it. Store assets and `README.txt` were already in place, and validation runs at
`verified` — a level above the `publish` this phase originally asked for.

Three constraints shaped the widgets, all of them Homey Cloud:

- **No `api.js`.** A settings page cannot call the app at all. The app settings page has since been
  removed — Homey Cloud has none, and it was information-only — which also retired the country-list
  cache that existed to feed it. What it showed now lives per device, where it is per device anyway.
- **No Web API, so a Homey device id cannot be resolved.** Homey's `devices` picker hands back a
  device id and resolving one needs `homey:manager:api`. The widgets use an **autocomplete** whose id
  *is* the serial the registry is already keyed by, so nothing has to translate.
- **`homey.dashboards` is missing from the published types**, like `homey.videos`. Both are declared
  in one place each, to delete when the types catch up.

The camera widget showed the **retained** thumbnail, never a live frame — a dashboard polls forever,
and waking a battery camera every minute would flatten it in a day. Working that through found a real
bug: `/snapshot/<sn>.jpg` preferred the live burst, so it now serves the free stored image by default
and takes a fresh one only for `?fresh=1`. That rule outlived the widget: **a widget reads what the
app already holds and never wakes a device.** The vacuum widget is the same bargain — it reads
capability values out of memory, which is why it can poll every 15 seconds and cost nothing, and it
writes `vacuumcleaner_state` rather than the SDK's clean verbs so the dashboard, the tile and a Flow
all move one value. It shows the robot's own activity beside that: Homey has no `returning`, so the
standard capability sits on `cleaning` while a robot drives home, and a dashboard is the one place
where that reads as a robot still working.

The three later widgets keep the same bargain. The **overview** lists every paired device from the
capability values the app holds — reachability, charge, the alarms and latched detections that are
true — with what needs attention sorted first. The **lock** writes `locked` through its listener and
takes two taps to unlock, because a stray touch must never open a door. The **activity** timeline
reads `lib/activity.ts`, a bounded in-memory record filled from the events each device already
receives: repeats on one device within a minute are merged into one counted row, and the record
starts empty on every app start, which the widget says rather than persisting a write per detection.
The shared reads the widgets make live in `lib/widget.ts`.

The **snapshot** widget is a camera widget again, and it is not the one described above: it has no
snapshot path of its own. It shows `EufyCameraDevice.widgetStill()` — the last still a *Take a
snapshot* press produced, else the retained event thumbnail — and its button runs the same
`runClientAction('snapshot')` as the tile and the Flow card. Its poll reads only a version token; the
picture travels, as base64 in the API answer, when that token moves. The **voice responses** and
**cleaning scenes** widgets drive the two Flow cards with live pickers (`playQuickResponse`,
`startScene`) through `runRawArg`, and read their lists through the same cached device methods those
pickers use. A doorbell wakes to list its responses, so that list is read when the widget loads and on
a retry, never on a poll.

**Linked detections** groups the activity record into incidents — reports across devices with no gap
longer than one to five minutes between them (`incidents()` in lib/activity.ts) — and by default shows
only the ones more than one device took part in. **Light effects** offers six favourites picked in the
widget's settings from the account gallery the *Play a light effect* card uses, beside `onoff` and
`dim`. The **battery report** and **entry sensors** are reads of values the app holds; a sensor's
"last opened" comes from the activity record and so covers this process only. The **camera grid**
shows four cameras' `widgetStill()` pictures on the snapshot widget's version-token bargain, and with
none chosen shows the four whose last detection is newest. The **mower** widget is the vacuum
widget's handler: a mower is `vacuum_clean` on another family, mapped to the same capabilities.

The **robot vacuum map** draws the map the SDK assembles from the robot's map stream (its `map`
event, routed by the registry to `EufyDeviceBase.onEufyMap`). lib/vacuum-map.ts samples the plane down
to at most 240 cells a side, crops it to the explored area, colours it by room, and places the docks,
no-go and no-mop zones, virtual walls and the robot on the same grid; the page flips and turns it the
way the vendor's app does. Only whole planes are drawn — the SDK does not know how an incremental one
applies. The robot publishes its map while it works, so the widget has nothing to show until a robot
has run since the app started, and says so.

**Not built:** a logging setting, and for most of this app's life the reason given for that was false.
It said the SDK's logger was already wired to the app's log. It was not — no `logger` was ever passed,
so the SDK used its `noopLogger` and said nothing at all, which is why a sign-in failing on a header
the app never saw read as a mystery. It is wired now (`sdkLogger` in `app.ts`): `warn` and `error`
always, `debug` only while no session is established, because 42 of its 59 call sites are per-frame
P2P paths that cannot fire before there is a stream. A level control is still not worth a setting
nobody will find.

## Sign-in, and what is actually left of it

**This no longer reads "nothing ships until this is fixed", and the reason is in the investigation's
own correction.** The failure that stopped a sign-in completing was THIS repo's, not the SDK's: the
client captured e-mail, password and country at construction and `login()` only built one when there
was none, so a second account signed in as the first. `Session.bindTo` rebuilds on a credential change
and the persisted session goes with it.

The two SDK defects behind the original `gtoken not equal userid error` are not refuted, but they were
diagnosed from a log where the country may itself have been wrong, so whether a correctly-routed login
still hits them is unconfirmed — defect 2 does still reproduce with no account at all. See
[login-gtoken-401.md](../investigations/login-gtoken-401.md), which says the same and asks for a
re-check rather than a fix on faith.

## Phase 6 — Publish and deprecate

**Prepared:** the changelog, the version and publish workflows (Athom's own actions), the user-facing
[migration guide](../migration.md), and the deprecation changeset for both old apps.

**Gated, and not on code:** the SDK is not on npm, and nothing has run against hardware. Both, plus
what to check first and in what order, are in [07 · Release](./07-release.md).

## Phase 7 — Read the write side of the manifest · **done**

Opened by testing on real hardware: the app derived its whole surface from `details[].reads[]` and
never read `details[].actions[]`, which is why a HomeBase showed guard mode and storage and little
else. The reasoning is in
[03 · `reads[]` is not the whole surface](./03-capabilities-and-flows.md#reads-is-not-the-whole-surface).

1. **The arming picker.** Fixed twice over: the `alsoCustom` binding now gets the same enum coercion
   the primary one does — without it the SDK's numeric `0` was rejected against string option ids and
   the picker simply stayed blank — and it is a readout rather than a picker, because the SDK sends
   three of the nine modes it reports. `narrowsWrite` is shared by the runtime binding and the
   generator, so the file on disk and the listener registration cannot disagree. The join is on
   `accessor`, not `property`.
2. **Argument-taking actions.** A card renders the SDK's published `args[]` as Homey controls, and
   the values are positioned against what *this* device publishes rather than what the card was
   generated from. Gave the HomeBase its alarm (`siren.trigger(seconds)`, `siren.stop()`) and the
   vacuum `locate(on)`. The PTZ verbs stay out: they state no arguments, so there is nothing to
   render them from — `left`/`right`/`up`/`down` are nullary and need only copy.
3. **Write-only members**, six wire-verified, each now a capability — both HomeBase volumes, the
   doorbell chime volume, camera privacy, and the two spotlight controls. Getable, holding the last
   value written through Homey, never charted. The other 23 are `unverified` and the SDK installs no
   setter for them, so they stay off the surface.
4. **Restart the HomeBase**, from `EufyMega.reboot(sn)` — an operation `describe()` cannot report
   because it is not a capability. `CLIENT_ACTIONS` names it; a test holds it against
   `EufyMega.prototype`. `renameDevice` is deliberately not offered.

Not in scope, and not this app's to fix: the six uncaptured guard modes and `setAlarmDelayConfig`.
Both are refusals the SDK makes on evidence, and both need a capture rather than code here.

5. **Pan and tilt**, four cards on the camera and doorbell tiles. Pure copy — `ptz.left`/`right`/
   `up`/`down` are nullary verified methods, so the mechanism from (2) already carried them.

**Blocked on the SDK, not on this app.** `ptz.zoom(dstZoom, region?)` and the `ptz.preset` sub-API
are the two PTZ controls still missing, and neither can be offered from here: `zoom` states no
arguments, and `preset` is an `answers` method whose verbs (`goto`, `save`, `list`) are nested inside
the object it returns and are not described at all. Both need a declaration in `eufy-sdk` —
`args: [{ name: "dstZoom", kind: "scalar" }]` for the first, and describing the sub-API for the
second. Offering either without that would mean this app inventing a signature the SDK did not
publish, which is the drift the whole derivation exists to prevent. Worth doing, but it lands in the
SDK first: [ci.yml](../../.github/workflows/ci.yml) pins the SDK to `beta-0.4.0`, so a change on
another branch turns this repo's CI red until it merges.

6. **The light's effect picker**, which turned the one effect control from a readout into a control.
   The running-effect id used to bind as a text sensor showing the gallery name, with the only write
   in a Flow card — so changing the lights meant opening the Flow editor. It is now an enum picker
   whose option domain is the account's gallery, installed per device at runtime with
   `setCapabilityOptions`; the picked id goes straight to `smart_light.setEffect` through the
   `runRawArg` path the Flow card already used. See
   [`effect-picker-domain.md`](../investigations/effect-picker-domain.md) for the platform basis, the
   one link still unverified on hardware, and the SDK gate underneath it.

**Left for a following pass:** copy for the other nullary verbs that already work
(`rtsp.publish`/`withdraw`, `doorbell.playQuickResponse`), and Flow **conditions**.

---

## Dependency graph

```
Phase 0 ✓ ──► Phase 1 ──► Phase 2 ──┬─► Phase 3 ──┐
                                     └─► Phase 4 ──┴─► Phase 5 ──► Phase 6
```

With both blockers cleared, Phases 3 and 4 are independent of each other and can proceed in either
order once Phase 2 lands. The only external dependency left is publishing SDK `0.1.0`, which gates
Phase 6 (a published Homey app cannot depend on a git branch), not development.

## Open work outside this repo

Things this app cannot fix by itself, each written up so someone can pick it up without the context
that produced it. Most land in `eufy-sdk`; `malloc-arenas.md` lands in the platform (Athom) — the in-app experiment
already ruled out every lever this app holds. The briefs live here because the evidence does.

| Brief | What it unlocks | State |
| --- | --- | --- |
| [`cmd-snapshot.md`](../investigations/cmd-snapshot.md) | A camera-side JPEG — would have deleted the decode entirely, and with it the ~57 MB an H.265 capture peaks at | **Closed.** No command makes a camera capture on demand (1028/6247 refused, 6249 known but inert). The station's stored per-event still is real and reachable in principle, but **superseded** by the child-process decode: a decoder-free image is only worth having while decoding is the problem, and it stopped being one. Not refuted — the two facts blocking it are one run away, and the brief keeps them |
| [`in-process-decoders.md`](../investigations/in-process-decoders.md) | Snapshots that fit — the decode is what kills the app | **Cause found.** A decoder per capture never settles: 46 → 160 MB in four captures, which is the forced-stop figure. A worker that is terminated settles flat. Fix is to move the decode, not to shrink the picture |
| [`go2rtc-frame.md`](../investigations/go2rtc-frame.md) | A still from the go2rtc Homey already runs — no decoder, no arena block | **Closed, negative — measured.** The API IS reachable and names our stream, but `/api/frame.jpeg` answers `500 exec: "ffmpeg"`: rendering a still needs the `exec` module Homey deliberately excludes |
| [`in-process-decoders.md`](../investigations/in-process-decoders.md) | Already landed: which decoders were measured, which was chosen, and the memory envelope | Answered; the envelope is unmeasured on a Homey |
| [`nas-test-stream.md`](../investigations/nas-test-stream.md) | A device-reported RTSP URL — deletes this app's candidate-path list and the `DESCRIBE` probe behind it | Open question; needs a capture |
| [`scoped-p2p-warm.md`](../investigations/scoped-p2p-warm.md) | Stops dialling stations nobody paired, and stops re-dialling ones that never answer | Understood; needs a decision, not a capture |
| [`sdk-import-cost.md`](../investigations/sdk-import-cost.md) | Takes barrel-import RSS out of every consumer's baseline. Measured on a Homey Pro 2026 the app idles at **119 MB against a hard 150 MB cap** — ~31 MB of discretionary budget in total — so this is the largest controllable block there is, and **the highest-value work left on memory** | **Landed, unmeasured on a Homey.** Lazy `mqtt`/`protobufjs` and the single-file bundle ([eufy-sdk#130](https://github.com/mega-yfue/eufy-sdk/pull/130)) are both in `beta-0.1.0` now. What that bought the app's idle figure is the number to take next |
| [`malloc-arenas.md`](../investigations/malloc-arenas.md) | If the 20–33 MB RSS steps are glibc arenas, `MALLOC_ARENA_MAX=2` in the app-host spawn environment caps them — proven unreachable from inside an app (`env.json` never touches `process.env`) | Experiment run; the ask now sits with Athom |
| [`effect-picker-domain.md`](../investigations/effect-picker-domain.md) | A light-effect picker **inside the light**, over the account's whole gallery, instead of a text readout plus a Flow card. Also the `setEffect` model gate, which is what makes the picker honest on the family members whose effect frame is not reversed | **Built; one platform fact unseen on hardware.** Enum `values` (Homey ≥ 12.0.1) and per-device `setCapabilityOptions` are both documented, but nobody here has watched a runtime-installed domain render — three checks in the brief settle it. The SDK gate is a one-line `available` argument and the app is already written for it |

## Risks

| Risk | Mitigation |
| --- | --- |
| ~~**B1 — Node 24 APIs**~~ | **Retired.** Full suite green on Node 22; no Node 24-only APIs. |
| **`openudid` isolation does not hold** on a real account — Homey and the phone app still fight | The SDK's own error names this as the fix, so it is well-grounded, but it is untested here. First thing to confirm against a real account in Phase 1. Fallback is the old separate-account advice. |
| **Unknown devices default to `camera`** — the classifier never returns "unknown" | The camera tile also requires `has("camera") \|\| has("video")`; `describe().source` reports classification confidence. |
| **SDK is a moving branch**, not a release | Pin to a commit while `0.1.0` is unpublished; the `file:` link makes drift visible immediately. |
| **Homey Pro memory** under concurrent streams | Hard concurrency cap, idle teardown, one shared HTTP server, stream budget honoured. |
| **Custom capability codegen drifts** from the SDK's property catalogue | The generator runs in CI and fails on drift, the way the SDK's own guard scripts do. |
| **App Store review** on a first submission | First-time submissions must be complete — all icons, images and texts. Budget Phase 5 properly rather than treating assets as a footnote. |
| **Real device data leaking** into the repo | The SDK's rule applies here too: no serials, P2P device ids, account ids, device names, IPs or capture files. Synthetic placeholders in every fixture, doc and commit message. |
