# The plan

A single Homey app for the **whole** eufy ecosystem — cameras, doorbells, HomeBases, locks, sensors,
robot vacuums, lawn mowers and lights — built on [`eufy-sdk`](https://github.com/mega-yfue/eufy-sdk),
replacing both [`com.eufylife.security`](https://github.com/martijnpoppen/com.eufylife.security) and
[`com.eufylife.home`](https://github.com/martijnpoppen/com.eufylife.home).

| # | Document | What it settles |
| --- | --- | --- |
| 1 | [Architecture](./01-architecture.md) | Where the SDK runs, how the app is layered, the session model |
| 2 | [Pairing & drivers](./02-pairing-and-drivers.md) | The eight category tiles, one login, per-category device lists |
| 3 | [Capabilities & Flows](./03-capabilities-and-flows.md) | Deriving Homey capabilities from the SDK property manifest; the Flow surface |
| 4 | [Media](./04-media.md) | Snapshots and live video — the one place the old app gave up |
| 5 | [Migration](./05-migration.md) | Deprecating two apps without stranding their users |
| 6 | [Roadmap](./06-roadmap.md) | Phases, exit criteria, and what blocks what |
| 7 | [Release](./07-release.md) | The two gates left, what to check on hardware first, and deprecating the old apps |

---

## The one-paragraph version

The old apps carry **one driver per model** — 37 camera drivers in the security app alone, each a
hand-maintained capability list. Every new eufy SKU is a code change, a new folder, a new set of
store images, a new release. `eufy-sdk` classifies devices dynamically and hands back a **property
manifest** per device, so the new app inverts that: **one driver per user-facing category**, with each
device's Homey capabilities derived at pair time from what the account actually reports. An unlisted
or future device pairs the same way a known one does. The Clean app already proved the shape — it
deprecated its five series drivers in favour of a single `Robovac`.

## Decisions

| | Decision | Why |
| --- | --- | --- |
| **D1** | The SDK is **embedded in the app**, not reached over a bridge | Homey Pro *is* a local Node host. The Home Assistant path needs `ha-eufy-sdk-bridge` because HA integrations are Python; Homey has no such gap. Requiring users to run Docker beside Homey would not pass App Store review and would be a poor experience regardless. |
| **D2** | **One driver per category**, capabilities derived at runtime | Kills the per-model driver explosion. See [02](./02-pairing-and-drivers.md). |
| **D3** | **Nine** pairing tiles — the eight codecs that map to a Homey class, plus Doorbells split out of Cameras | Doorbells split because Homey's device `class` is a static manifest field and `doorbell` unlocks native handling; `keypad` is its own SDK codec; `printer` is deferred. See [02](./02-pairing-and-drivers.md). |
| **D4** | **One app-level login**, shared by every driver, under the app's **own `openudid`** | Hue-style: authenticate once, then every category tile lists devices immediately. The app's own device identity keeps its session from displacing the phone app's — see F1 below. |
| **D5** | Live video is **eufy's own RTSP server** where the station serves it, handed to Homey's player as plain H.264 (`homey.videos.createVideoOther()`) | Homey's player froze on a HomeBase's own RTSP. The app passes the video on one picture at a time, without decoding or keeping it. An earlier draft served HLS from an in-app media server; it was removed. See [04](./04-media.md). |
| **D5b** | Where it will not, the app **relays the P2P stream over loopback** (`createVideoOther`, fragmented MP4) — **opt-in per camera, and the default for a camera without RTSP** | A HomeBase 3 on older firmware refuses TCP 554, and its cameras then have no other source of frames. Verified on hardware with raw H.264; served as fMP4 because a raw demuxer is fixed before the codec is known and an S1 Pro camera sends H.265. It is the one path where video passes through this process and the only one that costs memory the app does not otherwise need, so it is a choice rather than a default wherever RTSP exists. See [04](./04-media.md). |
| **D5c** | Ship for **both** platforms; on Cloud a camera has the Event image and nothing else | Cloud runs in Athom's datacenter with no LAN route to the station (no RTSP) and no P2P route to the camera (no relay), and it spawns no binary, so there is no Snapshot image either — the pushed Event image needs no decoder and still works. Stated to the user, never worked around. `lib/platform.ts` isolates the difference. See [04](./04-media.md). |
| **D6** | App id `com.eufylife` | Consistent with `com.eufylife.security` / `com.eufylife.home`, and the umbrella both collapse into. |
| **D7** | Standard Homey capabilities wherever one fits; custom capabilities generated from `describe().details` for what has no standard equivalent | The old app invented `CMD_*` / `NTFY_*` capabilities for things Homey already models (`alarm_motion`, `measure_battery`, `homealarm_state`). Standard capabilities get native UI, Insights, and voice for free. |

## Blockers — both dissolved against `beta-0.1.0`, and one new one from hardware

The plan was first written against `main`, where `src/` is scaffold stubs and npm carries an empty
`0.0.1`. The real SDK lives on the **`beta-0.1.0`** branch — 264 files, ~38k lines — and checking the
two blockers against it resolves both.

**B1 — Node floor. Not a blocker.** The SDK declares `engines: >=24.5.0`, but on Node **22.22.2**:

| Check | Result |
| --- | --- |
| `npm ci` | clean |
| `tsc --noEmit` | clean |
| `npm run build` | clean |
| `vitest run` | **2780 tests, 138 files, all passing** |
| Node 24-only API scan | no hits |

The floor is conservative, not load-bearing. **Action:** ask the SDK to lower `engines` to `>=22`, or
state why 24.5 is required — but the app is not waiting on it.

**B2 — snapshots. Settled: `ffmpeg` decodes them, in a child process.** Two images, and only one of
them spawns anything:

- **`camera().snapshotStored()`** — the latest validated push thumbnail, documented as performing
  "no network, storage, P2P, live-media, or transcoding work". A free snapshot, and the Event image.
- **`camera().live()` + an `ffmpeg` child** — Annex-B frames over P2P, one keyframe piped to a binary
  fetched once into `/userdata`, a JPEG piped back. The on-demand Snapshot image. It costs this app
  about a megabyte a capture, because the platform does not charge an app for its children.

A Homey Pro app CAN exec a binary — from its bundle or from `/userdata`, both measured — and is not
charged for the child's memory. The earlier note here said the opposite; it was wrong, and
[in-process-decoders.md](../investigations/in-process-decoders.md) records how. `EufyMegaOptions.ffmpegPath`
is still not used: this app resolves and pipes to its own binary rather than hand the SDK a path, so the
decode stays where the memory measurements were taken. The cost is that Homey Cloud spawns nothing at
all and therefore has no Snapshot image. See [04](./04-media.md).

**B3 — memory, and this one is open.** Athom state the cap is **150 MB RSS**, flat, with Node run at
`--max-old-space-size=64`. Measured on a Homey Pro 2026 this app idles at **119 MB**, so the whole
discretionary budget is ~31 MB — and one watched stream through the loopback relay takes most of it,
with RSS growing roughly in step with the bytes streamed and not coming back. The egress itself holds
nothing (measured: a zero-byte backlog and a flat off-heap figure across 24 MB of video), so this is
allocator behaviour rather than retention; `malloc-arenas.md` carries the evidence and the correction
to its own earlier explanation. **Action:** reduce idle RSS — the SDK barrel import is the largest
block the app controls — rather than tune the media paths, which are already close to free.

## What the SDK turned out to provide

Three findings that changed the design, not just the risk list.

**F1 — `openudid` ends the account-fighting problem.** The old app tells users, in the username label,
to make a second eufy admin account. The SDK's own contended-session error says what is actually
wrong: *"another client may be signed in with the same account and device identity, and each login
displaces the other's session; give each client its own openudid"*. `openudid` is a
`MegaClientConfig` option — "stable per-install device id (the auth token binds to it)", defaulting to
a value **derived from the email**, which is exactly why two SDK installs on one account collide.

The app sets its own stable `openudid`, persisted at first run. Homey then holds a session identity
distinct from the phone app and from the HA bridge, and stops trading logins with them. **The
separate-account advice is dropped** — it was a workaround for a shared device identity, not a cloud
limit.

**F2 — `describe()` is the right source for capabilities, not `device.properties`.** `describe()`
returns a `DeviceManifest` whose `details[]` carry, per capability, the `reads[]` actually installed
(`accessor`, `property`, `type`, `kind`, `unit`, `values`, `labels`, `writable`, `description`), the
offerable `actions[]` (with `args`), and the `events[]` it emits. It is derived from the **live bound
object**, so evidence gates, provider gates and unverified-write gating are already applied —
`device.properties` is the schema, `describe().details` is what this unit actually has. The earlier
draft named the wrong one. It also means Flow **action cards and triggers are generatable**, not just
capabilities.

**F3 — nine codecs, not eight.** `Codec` is
`station | camera | sensor | lock | keypad | vacuum | mower | light | printer`. `keypad` is its own
codec (the draft folded it into sensors) and `printer` exists. Doorbell is a **capability**, not a
codec — which confirms the doorbell driver splits on `has("doorbell")`.

## What comes from where

The app follows **the SDK for everything the device is or does**. The old apps are a source of
*product* judgement only — never of protocol knowledge.

**From `eufy-sdk`, exclusively — device truth:**

| | |
| --- | --- |
| Which tile a device belongs to | `describe().codec` + `capabilities` |
| Which capabilities it gets | `device.properties` — the property manifest |
| What they read | `getProperties()` |
| What fires a Flow | the SDK's semantic events |
| What a control does | the fluent capability API (`panTilt().rotate()`, `camera().snapshot()`, …) |
| Whether a control exists at all | the SDK's verified-write flags |
| Live media | the SDK's fMP4/CMAF egress |

**From the old apps — product judgement, carried deliberately:**

- The Flow **trigger vocabulary** (`personDetected`, `doorbellPress`, …), so rebuilt Flows are
  recognisable — see [05](./05-migration.md).
- The "use a separate eufy account" warning, which exists because of a real cloud constraint.
- The two-image device layout: a pushed **Event** image and an on-demand **Snapshot**.
- Per-category `deprecated: true` retirement — the Clean app already does this.
- The 37-model driver list, used as a **coverage checklist**, not as a driver list.
- Locales and brand colour. (The old app's `ffmpeg-binary.helper.js` was on this list as a [04](./04-media.md)
  fallback; the conclusion it reached — a Homey app can run a static `ffmpeg` — is confirmed and
  independently reimplemented in `lib/ffmpeg.ts`, but none of its code is reused.)

**From the old apps — nothing else. Specifically not:**

Parameter ids, command frames, value polarity, property names, `PropertyName.*` constants, or any
other wire detail. Both old apps are built on `eufy-security-client`; `eufy-sdk`'s `AGENTS.md` is
categorical about this:

> Older third-party eufy clients are **wrong** for this protocol, and a model will confidently
> reproduce them — a borrowed *name* may be credited to a third-party project, but that is provenance
> for a label only, never authority for behaviour.

That rule binds this repository too. The old app's source is a useful record of *what users wanted*
and *what broke*; it is not a reference for how to talk to a device. Where this plan cites old code —
the `setVideo()` excerpt in [04](./04-media.md), for instance — it is citing a **limitation**, not a
technique.

## Where the inspiration lands

| App | What we take |
| --- | --- |
| **Philips Hue** | Hub-first pairing and a single shared credential — authenticate once, then every category lists instantly. Also its discipline about *unreachable vs. removed*: a device that stops answering goes unavailable with a reason, it does not silently report stale state. |
| **Reolink** | The detection-type Flow vocabulary (person / vehicle / pet / package, each its own trigger) plus a generic "any detection" trigger with the type as a token, so a new detection class does not need a new card. Its snapshot-plus-video device layout is the target UX. |
| **Ecovacs / iRobot** | The standard `vacuumcleaner` class and `vacuumcleaner_state` enum rather than bespoke controls; consumable life as ordinary sensor capabilities; and room/zone selection as a Flow **argument** with a dynamic autocomplete, not one card per room. |
