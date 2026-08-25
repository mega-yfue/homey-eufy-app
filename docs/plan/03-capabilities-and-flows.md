# 3 · Capabilities & Flows

## Capabilities are derived, never hand-listed

The old security app hand-maintains a capability array per model — 37 of them, each drifting from the
others. `eufy-sdk` reports a **property manifest** per device, so the app derives the list instead.

At pair time, and reconciled on every `onInit`:

```js
const spec  = dev.properties;          // [{ name, type, unit, kind, writable, enumValues, … }]
const caps  = dev.describe().capabilities;
const homeyCaps = mapCapabilities(spec, caps);
```

`lib/capability-map.js` is the **single source of truth**, in the spirit of the SDK's one-members-table
rule: one entry per mapping, and the Flow cards, the settings UI and the capability options are all
projections of it. A table per concern, joined by name, is how one feature ends up spelled six ways.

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

| Property shape | Homey capability |
| --- | --- |
| `writable` + `bool` | custom boolean, `uiComponent: "toggle"` |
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

### Reconciliation

`addCapability` / `removeCapability` are expensive. On `onInit`, diff the derived list against
`getCapabilities()` and apply only the difference — typically empty. A firmware update that adds a
property surfaces as a new capability on the next init, which is the behaviour users expect and the
old app could only deliver with an app release.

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

## The Flow surface

### Triggers — keep the vocabulary, generalise the mechanism

The old app's detection triggers are what users' existing Flows are built on, so the vocabulary is
worth preserving even though the app id changes. One device trigger per SDK semantic event:

`motion` · `personDetected` · `strangerDetected` · `doorbellPress` · `petDetection` ·
`packageDelivered` · `packageTaken` · `packageStranded` · `soundDetected` · `cryingDetected` ·
`vehicleDetected` · `dogDetected` · `armingModeChanged` · `alarm` · `lockState` · `contactState` ·
`batteryLevel` · `batteryAlert` · `ptzNotify` · `smartLightState`

Plus, from Reolink, a generic **"any detection"** trigger carrying the detection type as a token — so
a detection class the SDK adds later works in Flows without an app release, and users who just want
"something happened" do not have to wire up twelve cards.

Detection triggers that carry a picture should expose it as an **image token**, which is what makes
"send me a photo when someone is at the door" a two-card Flow.

### Conditions

Every boolean and enum capability generates its condition automatically — no hand-written cards for
those. Hand-written conditions are only for what is not a capability: *is streaming*, *guard mode
is …*, *is a known face* (the old app had this and it is genuinely useful).

### Actions

Property writes come free from writable capabilities. Explicit action cards are only for verbs that
are not a property at all:

- PTZ move / preset (cameras with pan-tilt)
- Trigger and silence the siren (station and camera)
- Take a snapshot now (returns an image token)
- Start / stop the live stream
- Quick response (doorbells)
- Reboot the HomeBase — `describe()` marks this with `canReboot`, so the card is only offered where it
  works
- Snooze

These verbs come from the SDK's fluent capability API — `dev.panTilt()?.rotate(…)`,
`dev.camera()?.snapshot()`, `dev.light()?.setBrightness(…)` — not from anywhere else. Where the SDK
has no verb yet, the card is not written: a guessed wire call is exactly what the SDK's
"unverified writes throw rather than guess" rule exists to prevent, and working around it here would
put the guess in the app instead.

> **The bridge is not the ceiling.** `ha-eufy-sdk-bridge`'s WS protocol doc lists action verbs, guard
> mode writes, recording and talkback under *"Not yet exposed"*. That is **the bridge's** gap — it
> forwards property writes and has not wired the verbs — not a statement about the SDK, whose own
> README demonstrates `panTilt().rotate()`. Read that list as a to-do for the bridge, and check the
> SDK directly before concluding anything is unavailable here.

## Widgets

A camera widget — snapshot with a tap-to-live affordance — is the highest-value dashboard addition and
the one thing Reolink's app is regularly praised for. A guard-mode widget for the station is a close
second. Both are Phase 5; neither blocks anything.
