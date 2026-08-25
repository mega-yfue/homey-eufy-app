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
| **D3** | **Eight** pairing tiles: Cameras, Doorbells, HomeBase & hubs, Locks, Sensors, Robot vacuums, Lawn mowers, Lights | Doorbells split from cameras because Homey's device `class` is a static manifest field and `doorbell` unlocks native handling. See [02](./02-pairing-and-drivers.md). |
| **D4** | **One app-level login**, shared by every driver | Hue-style: authenticate once, then every category tile lists devices immediately. The eufy cloud allows one active session per account, so a per-driver login would fight itself. |
| **D5** | Live video over **HLS served by the app**, handed to `homey.videos.createVideoHLS()` | The SDK's fragmented-MP4 egress needs no native dependencies, and Homey ≥12.12.0 re-serves any registered video as WebRTC — so this works in the Web App and away from home. See [04](./04-media.md). |
| **D6** | App id `com.eufylife` | Consistent with `com.eufylife.security` / `com.eufylife.home`, and the umbrella both collapse into. |
| **D7** | Standard Homey capabilities wherever one fits; custom capabilities generated only for what has no standard equivalent | The old app invented `CMD_*` / `NTFY_*` capabilities for things Homey already models (`alarm_motion`, `measure_battery`, `homealarm_state`). Standard capabilities get native UI, Insights, and voice for free. |

## Blockers — resolve before Phase 1

Both live in `eufy-sdk`, not here. Neither is hard; both are load-bearing.

**B1 — Node floor.** The SDK declares `engines: { node: ">=24.5.0" }` and pins `24.5.0` in `.nvmrc`.
**Homey runs Node 22** on every platform as of Homey v12.9.0. The app cannot embed the SDK until the
SDK supports Node 22. This needs a real audit of Node 24-only API usage once the source lands, not
just an `engines` edit.

**B2 — JPEG snapshots without `ffmpeg`.** The SDK's snapshot path is one of the three that use
`ffmpeg`, and Homey apps have no system `ffmpeg`. Either the SDK grows a dependency-free
keyframe → JPEG path, or the app bundles a static binary the way the old app did
(`lib/helpers/ffmpeg-binary.helper.js` — proven, but ~30 MB of app bundle per architecture).
See [04](./04-media.md) for the recommendation.

> When filing either as an SDK issue, write it **consumer-agnostic** — `eufy-sdk`'s `AGENTS.md` bans
> naming a specific host or its stack in that repository, and `guard:consumer-agnostic` enforces it in
> CI. "A host runtime on Node 22" and "a caller without `ffmpeg` available", not "Homey".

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
- Locales, brand colour, and `ffmpeg-binary.helper.js` as the [04](./04-media.md) fallback — the only
  place old *code* is a candidate for reuse, and it touches no protocol.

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
