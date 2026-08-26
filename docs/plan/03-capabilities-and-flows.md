# 3 · Capabilities & Flows

## Capabilities are derived, never hand-listed

The old security app hand-maintains a capability array per model — 37 of them, each drifting from the
others. `eufy-sdk` reports a **property manifest** per device, so the app derives the list instead.

### The source is `describe()`, not `properties`

`device.properties` is the **schema** — every property the resolved model says this product can have.
`describe()` returns a `DeviceManifest` whose `details[]` is what **this unit actually installed**,
derived from the live bound object with evidence gates, provider gates and unverified-write gating
already applied. That distinction is the whole point of the SDK's "a described write is one a caller
can offer" rule, and it is the manifest the app reads.

```js
const m = dev.describe();          // DeviceManifest
for (const cap of m.details) {     // CapabilityDescriptor
  cap.capability;                  // "battery" | "light" | "ptz" | …
  cap.reads;                       // ReadDescriptor[] → Homey capabilities
  cap.actions;                     // ActionDescriptor[] (ActionSpec + name + args) → Flow actions
  cap.events;                      // string[] → Flow triggers
}
```

Each `ReadDescriptor` carries `accessor`, `property`, `type`, `kind`, `unit`, `values`, `labels`,
`writable` and `description` — everything needed to pick a Homey capability and render it, with no
eufy wire vocabulary crossing the boundary. `writable` is read off the bound object, so it already
means "a caller can write this **on this device**".

`lib/capability-map.js` is the **single source of truth** for the mapping, in the spirit of the SDK's
one-members-table rule: one entry per mapping, and the Flow cards, settings UI and capability options
are all projections of it.

### Rule 1 — a standard Homey capability wherever one fits

| SDK property / capability | Homey capability | Notes |
| --- | --- | --- |
| `battery` | `measure_battery` | plus `alarm_battery` from `batteryAlert` |
| `motion`, event `motion` | `alarm_motion` | |
| `contact`, event `contactState` | `alarm_contact` | |
| `lockState`, event `lockState` | `locked` | writable → the lock control |
| guard mode, event `armingModeChanged` | `homealarm_state` | `armed` / `disarmed` / `partially_armed` |
| `light` (camera floodlight / smart light) | `onoff`, `dim` | `light_hue` / `light_saturation` / `light_temperature` where reported |
| temperature / humidity | `measure_temperature`, `measure_humidity` | |
| Wi-Fi RSSI (`kind: dbm`) | `measure_signal_strength` | |
| vacuum run state | `vacuumcleaner_state` | see below |
| `alarm` / siren active | `alarm_generic` | |

Standard capabilities get native UI, Insights history, voice control and Flow cards for free. The old
app's `CMD_*` / `NTFY_*` custom capabilities re-invented several of these and got none of it.

### Rule 2 — everything else follows the property's shape

The same rule the bridge documents for Home Assistant entities, so the two hosts stay aligned:

A writable boolean becomes a **button**, not a toggle. Both hold state — Homey's own `volume_mute` is
a `getable`, `setable` boolean button — but most of these are configuration (status LED, image flip,
watermark, WDR), and a page of toggles reads as a control panel when it should read as a list of
switches.

Device *settings* would be the obvious home for configuration, and they are the wrong one: Homey
declares settings statically per driver, while this app's properties are resolved per device. A
settings form would have to list the union of everything any device might expose and show most of it
to devices that do not have it — exactly the per-model guessing the app exists to avoid.

| Property shape | Homey capability |
| --- | --- |
| `writable` + `bool` | custom boolean, `uiComponent: "button"` |
| read-only `bool` | custom boolean, `uiComponent: "sensor"` |
| `enum` | custom enum, `uiComponent: "picker"`, values from `enumValues` |
| `number` + `writable` | custom number, `uiComponent: "slider"`, `min`/`max`/`unit` from the spec |
| `number` read-only | custom number, `uiComponent: "sensor"`, `insights: true` |
| anything else | omitted, with a log line |

Custom capability **definitions** are static files under `.homeycompose/capabilities/`, so they cannot
literally be generated at runtime — but they can be generated at **build time** from the SDK's own
property catalogue by a script in `tools/`, which keeps the hand-maintenance at zero. This is the one
place the app needs a codegen step, and it is worth it.

### Rule 3 — evidence gates the capability, not a null value

If a device never reported a property, the capability is **not installed**. This mirrors the SDK's
evidence-gated getters. Likewise, a property whose write the SDK marks unverified gets a read-only
capability, never a control that silently does nothing.

### Reconciliation — and it is not only at init

`addCapability` / `removeCapability` are expensive, so diff the derived list against
`getCapabilities()` and apply only the difference.

But init is not the only moment it changes. The SDK emits **`deviceCapabilities`**
(`{ deviceSn, gained, capabilities }`) when a device reports evidence it hadn't before — the `Device`
re-resolves and re-binds **in place**, so the accessor appears on the object the app is already
holding. The app subscribes to that event and re-reconciles then.

Capabilities only ever widen; the SDK never retracts one. So reconciliation is add-only in practice,
and a `removeCapability` should be treated as a bug signal rather than a normal path.

## Vacuums and mowers

Follow Ecovacs / iRobot rather than inventing controls:

- `vacuumcleaner_state` (enum: `cleaning`, `spot_cleaning`, `docked`, `charging`, `stopped`) as the
  primary control, plus `onoff`.
- Consumable life (brush, filter, side brush) as ordinary read-only number capabilities with
  `insights: true` — Homey then charts them, and a Flow can warn at a threshold with no extra cards.
- Fan speed as an enum capability, not four separate actions.
- **Room and zone cleaning is a Flow argument, not a Flow card.** One `clean_room` action with an
  autocomplete argument populated from the device's map. One card per room is how the card list
  becomes unusable in a house with twelve rooms.
- Mowers reuse the same shape where the SDK reports the same properties. Where a mower has no
  standard analogue (schedule, cutting height), Rule 2 handles it.

## HomeBases

The station tile is the one where the derived surface is visibly thinner than what the SDK offers, so
it is worth writing out what a HomeBase actually exposes and where each piece currently lands.

| What the SDK has | Where it lives | On the tile today |
| --- | --- | --- |
| Guard mode, **read** — 9 modes (`away`, `home`, `schedule`, `custom1..3`, `off`, `geo`, `disarmed`) | `arming.mode`, property `armingMode` | `homealarm_state` + `eufy_arming_armingmode` |
| Guard mode, **write** — 3 modes only (`away` 0, `home` 1, `disarmed` 63) | the same member's `args[0].values` | `homealarm_state` writes all three; the generated picker wrongly offers nine |
| Alarm on / off | `siren.trigger(seconds)`, `siren.stop()` | ✗ neither |
| Alarm volume, 0–100 % | `siren.alarmVolume` — **write-only** | ✗ invisible |
| Alarm tone | `siren.alarmTone`, property `hubAlarmTone` | ✓ when the station reports the param |
| Alarm duration | `siren.alarmDuration` | ✓ when reported |
| Voice-prompt volume, 0–100 % | `audio.promptVolume` — **write-only** | ✗ invisible |
| Alarm / arm delay per mode | `arming.setAlarmDelayConfig(mode, config)` | ✗ not offerable — see below |
| Restart the hub | `EufyMega.reboot(sn)` — **not a capability** | ✗ invisible |
| Rename | `EufyMega.renameDevice(sn, name)` — **not a capability** | ✗ invisible |
| SD card state, free / total storage | `storage` | ✓ |

### Custom guard modes are the SDK's refusal, not the app's gap

Worth stating plainly, because it looks like a hole and is not one. The SDK captured the guard-mode
write byte-exact on a T8030 and re-confirmed all three live: `away`, `home`, `disarmed`. The other
six modes are **named by the vendor's app but never observed leaving it**. On a fire-and-forget wire a
wrong `mode_type` looks exactly like success, so the SDK reads all nine and sends three — and says so
in one declaration: `enumValues` carries the nine labels, the setter's `args[0].values` carries the
three integers.

The app is meant to render "nine labels, three choices" off that declaration. It renders nine
choices, because it derives the picker's options from the READ domain and its writability from
`ReadDescriptor.writable`, never looking at the setter's own argument. Six of those nine will be
refused by the SDK. **Closing this needs a capture of one of the six leaving the vendor's app, in the
SDK — not a change here.** What belongs here is not offering what cannot be sent.

### Alarm delay is deliberately not offerable

`setAlarmDelayConfig` takes a mode *and* a whole nested config: which sensor channels the delay
applies to, a second countdown whose trigger is unconfirmed, and per-device action codes whose
meaning is unknown. The corresponding GET replied empty in every capture, so the current config
cannot be read back and a partial write risks clobbering the rest. The SDK ships it as
caller-supplies-everything for exactly that reason, and there is nothing sound to render it as. It
stays off the surface until the GET is understood.

## `reads[]` is not the whole surface

Everything above traces to one thing: the app derives its capabilities from `details[].reads[]`, and
its Flow actions from the SDK's nullary `method()` members. It never reads `details[].actions[]`.
Three consequences, in the order they cost the user something:

**1. Write-only members are invisible.** A member the device does not report back has no getter, so
it produces no `ReadDescriptor` and does not appear in `properties` either — it exists only as an
entry in `actions[]`. There are 29 SDK-wide, six of them wire-verified rather than `unverified`:

| Member | What it is |
| --- | --- |
| `siren.alarmVolume` | HomeBase alarm volume 0–100 %, verified audible on a T8030 |
| `audio.promptVolume` | HomeBase voice-prompt volume 0–100 %, verified audible |
| `audio.ringtoneVolume` | Doorbell chime volume 0–100 %, wire verified live |
| `camera.privacy` | Privacy mode |
| `light.colorTemp` | Colour temperature, 0 warm → 100 cool |
| `light.spotlightEnabled` | Spotlight master switch |

These are ordinary controls — a volume slider, a switch. What makes them awkward is that Homey
capabilities are getable-and-setable by default, and there is nothing to get. A `setable: true,
getable: false` capability is the honest shape; the value shown is then the last one this app wrote,
which is worth being explicit about rather than pretending it is the device's state.

**2. A setter's argument domain is ignored.** `describeWrite` publishes the write's own `values`,
`min`, `max`, `kind` — the guard-mode narrowing is the case that bites, but any member whose write
domain differs from its read domain has the same problem. Reading it means joining `actions[]` back
to `reads[]`, and the join key is **`accessor`, not `property`**: a setter's `reflects` names the
member (`mode`), while the read names the flat property (`armingMode`). Those differ often enough
that getting it wrong would look like the feature simply not working.

**3. Argument-taking actions have no rendering.** `resolveAction` refuses anything whose spec does
not state `args: []`, which is right as a default and is why `siren.trigger(seconds)`, `locate(on)`,
the PTZ verbs and `smart_light.setEffect` are all absent. `ActionSpec.args[]` carries `kind`, `min`,
`max`, `values` and `labels` — enough to generate a Homey Flow argument (`number`, `dropdown`,
`checkbox`) per arg. This is the single change that unlocks the most surface across every tile.

### Two defects this turned up

- **The generated arming picker never fills in.** `eufy_arming_armingmode` is an enum, and the
  `alsoCustom` branch of `capabilitiesFor` builds its binding without `coercionFor` — so the SDK's
  numeric `0` is pushed at a capability whose option ids are the strings `"0"`, `"1"`, `"63"`, and
  Homey rejects it. Same class as the bug fixed for the primary binding; the second binding was
  missed. It is the only `alsoCustom` entry affected today, because the vacuum's is a string.
- **That same picker is setable with nine options**, per the narrowing above.

### Not capabilities at all

`reboot` and `renameDevice` live on `EufyMega`, not on a capability module, so they are absent from
`describe()` by construction and no amount of manifest reading will surface them. Both are
wire-confirmed and hardware-tested. They need to be named explicitly by this app — a Flow action card
each, with `reboot` gated on the device being a HomeBase (the SDK throws for anything else, and the
hub takes everything behind it offline for a minute or two, so it wants a confirmation-shaped card
rather than a silent one).

## The Flow surface

### Triggers — keep the vocabulary, generate the cards

Each `CapabilityDescriptor` carries `events[]`, and the client's `EufyMegaEventMap` is the typed union
of every semantic event, so the trigger set is **derivable** rather than hand-listed. The old app's
vocabulary survives because it is the SDK's vocabulary too:

`motion` · `personDetected` · `strangerDetected` · `doorbellPress` · `petDetection` ·
`packageDelivered` · `packageTaken` · `packageStranded` · `soundDetected` · `cryingDetected` ·
`vehicleDetected` · `dogDetected` · `armingModeChanged` · `alarm` · `lockState` · `contactState` ·
`batteryLevel` · `batteryAlert` · `ptzNotify` · `smartLightState`

Implemented in `lib/flow.ts` and generated per driver by `tools/gen-flow.ts`. Two details the design
did not anticipate:

- **Flow card ids must be unique across the whole app**, not per driver — and most of these events are
  emitted by several tiles (a battery alert comes from cameras, locks, keypads and sensors alike). So
  ids are namespaced by tile, `eufy_<tile>_<event>`, which is what lets each driver declare only the
  cards its devices can fire.
- **Which events a driver can declare** needs a scope table, because Flow cards are static while
  capabilities are per device. `TILE_CAPABILITIES` in `lib/routing.ts` is that table — nine rows, the
  same category-level granularity as the tiles, never per model. Over-inclusion is the safe direction:
  a card that never fires costs nothing, an omitted one makes a real event unreachable.

Two mechanisms make this cheap:

- **`eufy.on("event", …)`** is a catch-all firing for every semantic event with the payload tagged by
  `eventName`. One listener fans the lot to the registry — no listener per name, and no missed event
  when the SDK adds one.
- A generic **"any detection"** trigger (from Reolink) carries the type as a token, so a detection
  class added later works in Flows with no app release.

Detection triggers that carry a picture expose it as an **image token**, which is what makes "send me
a photo when someone is at the door" a two-card Flow.

### Conditions

Every boolean and enum capability generates its condition automatically — no hand-written cards for
those. Hand-written conditions are only for what is not a capability: *is streaming*, *guard mode
is …*, *is a known face* (the old app had this and it is genuinely useful).

### Actions

Property writes come free from writable capabilities. Beyond those, `ActionDescriptor` gives the app
everything an action card needs — `name`, `description`, `form` (`momentary` | `stateful`),
`reflects`, and typed `args[]`.

Homey declares Flow cards **statically**, though, so the manifest cannot be the build-time source: it
describes one resolved unit, and the card has to exist before any device is paired. The surface is
therefore generated in two halves, both driven by the SDK's own declaration:

- **Build time** (`tools/gen-flow.ts` → `lib/flow.ts` `offeredActions`) walks the `method()` members
  of each capability in `TILE_CAPABILITIES` and writes one card per tile. `method()` is the SDK's own
  mark for a verb captured on real hardware; its `writeOnly` + `unverified` siblings
  (`stopCleaning`, `startWashingMops`, …) are not method members and can never reach the surface.
- **Call time** (`lib/flow.ts` `resolveAction`) checks the card's method against *this* device's
  `describe().actions` before calling it. The card exists for the whole tile; the method exists only
  on the units that gave evidence for it, so a legacy Tuya robot gets a sentence rather than a
  `TypeError`.

`ACTION_TITLES` is a **gate, not a fallback** — the opposite of `EVENT_TITLES`. An event with no
title still gets a card, because an event that cannot reach a Flow is lost the moment it fires; a
method with no title gets no card at all, because an auto-generated name on a button that commands
real hardware is worse than no button. Adding a verb to the surface is one line of copy.

Only **no-argument** actions are offered today: a card with no `args` of its own renders as a plain
button, and `resolveAction` refuses anything whose published spec does not state `args: []`. An
argument-taking verb (`siren.trigger(seconds)`, `locate.locate(on)`) needs its argument rendered
before it can be offered, which is the next step here. PTZ, siren, quick response and reboot follow
the same pattern.

A `mower` shares the `vacuum_clean` module with a robot vacuum — one clean line in the SDK — so it
gets the same verbs under its own vocabulary via a per-tile copy override.

### Command capabilities

Some Homey capabilities are a state you **set** and the device stores; a robot's is a state it
**reports**, and the way to change it is to tell the robot to do something. `vacuumcleaner_state` is
the case: the SDK publishes `activity` read-only, so a plain `writable` mapping would leave the
device tile's picker inert.

A `STANDARD` entry can therefore carry a `command` instead: the set of SDK verbs behind it, and a
resolver from Homey value to verb. Writability then comes from whether *this* device published any
of those verbs, not from whether the read is settable, and `EufyDeviceBase` routes the write to
`runAction` rather than `setProperty`.

This is what makes Homey's **own** capability Flow cards work. `vacuumcleaner_state` ships `clean`,
`dock` and `stop` — highlighted in the Flow editor and translated into thirteen languages — and they
set the capability, which lands on the command binding. So the app writes none of those three. It
adds one card of its own, `Resume cleaning`, because Homey has no equivalent and without it a paused
robot can only be started afresh.

| Homey value | eufy verb | why |
|---|---|---|
| `cleaning` | `resumeCleaning` when paused, else `startCleaning` | the SDK is explicit that starting is a *fresh* run, so it would throw away a paused job |
| `stopped` | `pauseCleaning` | eufy's true stop verb is `unverified`, and an AIoT write is fire-and-forget, so a wrong method number would look like success |
| `docked`, `charging` | `returnToDock` | driving home *is* how the robot charges; there is no separate "go and charge" verb |
| `spot_cleaning` | *refused* | no confirmed spot-clean verb, and `startCleaning` would do the whole floor instead |

The resolver sees the device's **current** value for the same property, which is what lets the paused
case pick a different verb; it also drops any verb this unit did not publish, falling back down the
list (resume → start) rather than failing.

Three things stay hand-written, because they are app concerns rather than device verbs:

- Start / stop the **live stream** (a Homey media-lifecycle concern, see [04](./04-media.md)).
- **Take a snapshot now** returning an image token — the SDK returns a `Buffer`; wrapping it as a
  Homey image token is the app's job.
- The generic **any-detection** trigger described above.

`undescribedActions[]` lists installed, callable actions the SDK has not described. Those are
deliberately **not** turned into cards — an undescribed action cannot be offered safely — but they are
worth logging at debug, because the list is the SDK's own to-do surfacing itself.

> **The bridge is not the ceiling.** `ha-eufy-sdk-bridge`'s WS protocol doc lists action verbs, guard
> mode writes, recording and talkback under *"Not yet exposed"*. That is **the bridge's** gap — it
> forwards property writes and has not wired the verbs. On `beta-0.1.0` the SDK has all of them, and
> `describe().actions` enumerates exactly which ones a given device installed.

## Widgets

A camera widget — snapshot with a tap-to-live affordance — is the highest-value dashboard addition and
the one thing Reolink's app is regularly praised for. A guard-mode widget for the station is a close
second. Both are Phase 5; neither blocks anything.
