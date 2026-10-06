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

#### `onoff` means the DEVICE is on

Only the property that answers *"is this device on"* may claim it. That is not the same as "any
switch the device has", and treating it as such produced a real bug: a Floodlight Cam carries both
`camera` and `light` (the `light` capability is detected off genuine spotlight params — 1400, 1401,
1403, 6080, 6082 — and floodlight model names), both mapped to `onoff`, and `capabilitiesFor`
resolves a duplicate first-wins off manifest order. The user got one switch that turned off either
the camera or the spotlight, with no way to tell which.

So the spotlight is its own control now, and its brightness went with it — Homey renders `dim` as the
brightness of whatever `onoff` switches, so a camera `onoff` beside a spotlight `dim` would be the
same lie, quieter. A robot's `power` is out for a different reason: the SDK is explicit that it is the
power switch and **not** a way to start a job, and beside `vacuumcleaner_state` an `onoff` reads as
start/stop and would be pressed as one. All three are still offered, as generated capabilities named
for what they do — *Spotlight*, *Spotlight brightness*, *Power*.

A duplicate is fine where both properties answer the same question — a lock's charge read from two
params is still one battery level — and `test/standard-collisions.test.ts` is the line between the
two: it walks every pair of capabilities that can co-occur on a tile, and fails on any shared standard
id that is not listed with a reason.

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

That applies to the app's OWN configuration too — but only where a device genuinely might not have
the thing, and **neither of this app's two preferences is such a case**. They are driver settings.

The rule asks whether a control would reach a device that cannot use it. Live video is gated on the
`camera` or `rtsp` accessor, and `camera` is a codec BASELINE: every device on the camera and doorbell
tiles reports it, including one that has reported nothing else at all. The detection reset time is
gated on the device carrying a detection alarm, which every device on those two tiles and the sensor
tile does. Both gates select a whole tile, so a row on those drivers is shown to exactly the same
devices the capability was — and it is shown *reliably*, where a runtime `addCapability` can fail or
arrive late and leave the control simply missing. That is how live video came back: reported absent
from the tile AND the settings page.

The driver that made the original cost visible was the catch-all, which accepted everything and so
showed a robot vacuum a live-video source. It is gone. The nine tiles are categories again and each
declares only its own: `station`, `lock`, `keypad`, `vacuum`, `mower` and `light` declare neither.

A value chosen while these were capabilities is carried into its setting by `adoptPreferences` before
the capability is removed; the definitions stay frozen in `RETIRED` so that removal is legal.

So driver settings hold what every eufy device has (its serials, and which account it came from), the
two app-owned choices on the tiles that have them, and the RTSP address — the one value that may not
become a capability at all, because it carries credentials.

| Property shape | Homey capability |
| --- | --- |
| `writable` + `bool` | custom boolean, `uiComponent: "button"` |
| read-only `bool` | custom boolean, `uiComponent: "sensor"` |
| anything with `enumValues` | custom enum, `uiComponent: "picker"` (`"sensor"` read-only), values from the labels |
| `number` + `writable` | custom number, `uiComponent: "slider"`, `min`/`max`/`unit` from the spec |
| `number` read-only | custom number, `uiComponent: "sensor"`, `insights: true` |
| anything else | omitted, with a log line |

**Labels decide the enum row, not the wire type.** Half the SDK's named domains are stored as numbers
— a siren's volume is 1/2/3 for Low/Mid/High, a robot's suction 0..5 for Quiet..MaxPro — and shaping
those from `type` alone put a raw wire integer under a slider with no hint that 4 means BoostIQ. The
bridge already drew the line here ("a fixed set of choices is a select when writable, a labelled
sensor otherwise, regardless of the wire `type`"), so this is the two hosts agreeing again.

**`writable` also means the write is reachable by NAME.** The SDK's flag says a setter exists, and a
`writtenElsewhere` member deliberately puts it on another member — sometimes a plain write under the
same property name (`audio` owns a doorbell's `ringtoneVolume`), sometimes a METHOD with its own
signature (`locate()`, `setRecordingMode()`). This app writes through `setProperty`, which resolves a
name against the modules' `write` lambdas, so only the first kind works. `hasWriteRoute` is the check;
without it `locate.locating` shipped as a "Turn Locating on or off" card beside "Find the robot" — the
card that really is that wire — and every run of it threw `CapabilityNotSupportedError`.

Custom capability **definitions** are static files under `.homeycompose/capabilities/`, so they cannot
literally be generated at runtime — but they can be generated at **build time** from the SDK's own
property catalogue by a script in `tools/`, which keeps the hand-maintenance at zero. This is the one
place the app needs a codegen step, and it is worth it.

### Every custom capability carries a glyph

Homey draws a standard capability with artwork it ships itself. A custom one gets nothing, and a
camera carrying thirty of them is thirty identical rows separated only by their titles — the cost of
deriving the surface rather than hand-listing it, paid in legibility. A capability definition takes an
`icon`, so each one names a glyph in `assets/capabilities/`.

The choice is **presentation**, so it is made here and not in the SDK, and it is made by RULES over
the capability id rather than by a table with one row per capability — for the same reason
`lib/device-icon.ts` derives a device's glyph from its capabilities rather than from its model. A rule
names a concept, not a property: every volume is a speaker whether it belongs to a siren, a doorbell
or a vacuum, and an SDK release that adds a property gets a sensible glyph with no edit here. Where no
rule claims an id, the SDK capability it came from supplies one; `lib/capability-icon.ts` holds both
tables and `test/capability-icon.test.ts` proves the mapping is total.

The art is [Bootstrap Icons](https://icons.getbootstrap.com/), MIT, vendored verbatim by
`tools/gen-capability-icons.ts` because an app bundle resolves no `node_modules` on a Homey. It paints
with `fill="currentColor"`, exactly as this app's own driver glyphs do, so Homey themes it for free.
Two limits are worth stating rather than working around: the set ships no animal, so "Pet detected"
is drawn with this app's own dog glyph — the art is specific where the title is general, which is the
honest direction for a compromise; and a **retired** definition is left without one, because those
entries are frozen at what was last generated and nothing is assigned one to draw.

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
| Alarm on / off | `siren.trigger(seconds)`, `siren.stop()` | ✓ two Flow cards |
| Alarm volume, 0–100 % | `siren.alarmVolume` — **write-only** | ✓ slider |
| Alarm tone | `siren.alarmTone`, property `hubAlarmTone` | ✓ when the station reports the param |
| Alarm duration | `siren.alarmDuration` | ✓ when reported |
| Voice-prompt volume, 0–100 % | `audio.promptVolume` — **write-only** | ✓ slider |
| Alarm / arm delay per mode | `arming.setAlarmDelayConfig(mode, config)` | ✗ not offerable — see below |
| Restart the hub | `EufyMega.reboot(sn)` — **not a capability** | ✓ Flow card |
| Rename | `EufyMega.renameDevice(sn, name)` — **not a capability** | ✗ deliberately not offered |
| SD card state, free / total storage | `storage` | ✓ |

### Custom guard modes are the SDK's refusal, not the app's gap

Worth stating plainly, because it looks like a hole and is not one. The SDK captured the guard-mode
write byte-exact on a T8030 and re-confirmed all three live: `away`, `home`, `disarmed`. The other
six modes are **named by the vendor's app but never observed leaving it**. On a fire-and-forget wire a
wrong `mode_type` looks exactly like success, so the SDK reads all nine and sends three — and says so
in one declaration: `enumValues` carries the nine labels, the setter's `args[0].values` carries the
three integers.

The app renders "nine labels, three choices" off that declaration. A Homey enum has ONE domain for
both directions, so the two cannot both be honoured, and the read domain has to win — a station
sitting in `schedule` must still render. The generated `eufy_arming_armingmode` is therefore a
READOUT (`setable: false`), and the write goes through `homealarm_state` beside it, which covers
exactly the three settable modes. `narrowsWrite` is the rule, shared by the runtime binding and the
capability generator so the file on disk and the listener registration cannot disagree.

**Closing the other six needs a capture of one leaving the vendor's app, in the SDK — not a change
here.** A test pins the SDK's settable set, so a capture that widens it fails in CI rather than being
discovered from a user.

### Alarm delay is deliberately not offerable

`setAlarmDelayConfig` takes a mode *and* a whole nested config: which sensor channels the delay
applies to, a second countdown whose trigger is unconfirmed, and per-device action codes whose
meaning is unknown. The corresponding GET replied empty in every capture, so the current config
cannot be read back and a partial write risks clobbering the rest. The SDK ships it as
caller-supplies-everything for exactly that reason, and there is nothing sound to render it as. It
stays off the surface until the GET is understood.

## `reads[]` is not the whole surface

The gap above traced to one thing: the app derived its capabilities from `details[].reads[]` and its
Flow actions from the SDK's nullary `method()` members, and never read `details[].actions[]`. Three
consequences, and what each turned into:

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

Each now gets a capability. A capability rather than a Flow card, because a volume wants to be a
slider on the device, not something you build a Flow to reach.

What makes them awkward is that Homey capabilities are getable-and-setable by default, and there is
nothing to get. `getable: false` is not the answer: every built-in capability that uses it is a
momentary button (`button`, `volume_up`, `windowcoverings_tilt_up`), never a value. So the capability
stays getable, and the value shown is **the last one written through Homey** — which Homey stores
when the write succeeds, and which is right until someone changes it in the eufy app. It is never
charted: Insights plots a value over time, and this one would be a flat line at the last write.

The write goes through the bound setter, not `setProperty` — with no name in the flat property
namespace there is nothing for `setProperty` to resolve. The setter is named by the SDK's own
convention, `writeAs ?? set<Member>`; `light.spotlightEnabled` is the member that renames itself.

The other 23 write-only members stay off the surface: they are `unverified`, and the SDK installs no
setter for one at all. Mirroring that gate statically keeps 23 dead capability files out of
`app.json`.

**2. A setter's argument domain is ignored.** `describeWrite` publishes the write's own `values`,
`min`, `max`, `kind` — the guard-mode narrowing is the case that bites, but any member whose write
domain differs from its read domain has the same problem. Reading it means joining `actions[]` back
to `reads[]`, and the join key is **`accessor`, not `property`**: a setter's `reflects` names the
member (`mode`), while the read names the flat property (`armingMode`). Those differ often enough
that getting it wrong would look like the feature simply not working.

**3. Argument-taking actions had no rendering**, which is why the HomeBase had no way to sound its
alarm. A card now renders the SDK's own published arguments, driven by the `kind` vocabulary:
`boolean` is a checkbox, a stated `values` domain is a dropdown, the numeric kinds are a number field
carrying whatever `min`/`max` the SDK stated, and an unmodelled kind degrades to text rather than
failing to build — the fallback the SDK's open union asks every caller to write.

At call time the values are positioned against the arguments **this device** publishes, not against
what the card was generated from, so a card that has drifted refuses rather than sending a wrong
frame. A required argument the card did not fill in refuses; an optional one may be omitted, leaving
the SDK's own default. A dropdown over a numeric domain hands the number back, not its option id.

Only STATED arguments render: `undefined` args mean nobody has described them yet, which is a
different promise from `[]`, and such a method stays off the surface. That is why the PTZ verbs are
still absent — `rotate(direction, zoom = 1.0)` and `zoom(dstZoom, region?)` state no arguments, so
there is nothing to render them from. `left`/`right`/`up`/`down` are nullary and need only copy.

### Two defects this turned up, both fixed

- **The generated arming picker never filled in.** `eufy_arming_armingmode` is an enum, and the
  `alsoCustom` branch of `capabilitiesFor` built its binding without `coercionFor` — so the SDK's
  numeric `0` was pushed at a capability whose option ids are the strings `"0"`, `"1"`, `"63"`, and
  Homey rejected it. Same class as the bug fixed for the primary binding; the second binding was
  missed. It was the only `alsoCustom` entry affected, because the vacuum's is a string.
- **That same picker was setable with nine options**, per the narrowing above.

### Not capabilities at all

`reboot` and `renameDevice` live on `EufyMega`, not on a capability module, so they are absent from
`describe()` by construction and no amount of manifest reading will surface them. Both are
wire-confirmed and hardware-tested.

`CLIENT_ACTIONS` is where this app names them, and it is the exception to every rule above: it is
hand-written, and each entry is a promise that the operation exists, with nothing generated to check
it against. A test holds each `method` against `EufyMega.prototype`, which is as close as this side
can get.

**Restart the HomeBase** is offered on the station tile — the only tile whose devices can be one —
and carries a hint, because the hub drops its connection for a minute or two and everything behind it
goes offline with it. The SDK refuses a serial that is not a HomeBase, so the refusal arrives as a
throw; the reason is logged and the user gets the same sentence every other unavailable action gives.

**Rename is deliberately not offered.** It renames the device in the eufy cloud, which is not what a
Homey user means when they rename a device in Homey, and the two names then disagree in a way nobody
asked for.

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
  same category-level granularity as the tiles, never per model. Over-inclusion is the safe direction
  *for the table*: a card that is never declared makes a real event unreachable, and no later
  narrowing can bring it back.
- **A declared card is then narrowed per device**, which is what keeps over-inclusion cheap. Homey
  lets a card's device argument be filtered by CAPABILITY and by nothing else, so each detection card
  carries `$filter: capabilities=<its own detection capability>` — `detectionCardFilter` in
  `lib/flow.ts`, the trigger twin of the `CAPABILITY_CARD_FILTER` that keeps "Tilt up" off a doorbell.
  The marker is the capability the reconcile installed from the events the SDK says *this unit* emits
  (`alarmIdsForEvents`), so the Flow surface narrows exactly as far as the SDK's evidence does and no
  further — which is as far as an event's `claim` carries it: a camera is offered "A vehicle was
  detected" where it reports the AI-type bitmask that has a vehicle bit, and a pet where it reports
  either of the two ids the vendor puts behind one switch (see below). The tile table stays over-inclusive on purpose, because it says what a
  DRIVER may declare and the generator has no device in front of it. See
  [`investigations/detection-scope.md`](../investigations/detection-scope.md).
- **A filter is only as good as the capability behind it.** A marker no device can be given turns the
  narrowing into a card that reaches nobody, and `describe().details` has one blind spot that does
  exactly that: it is built from the LIVE BOUND OBJECTS, so a capability module with no members and
  no actions binds to nothing and appears in no descriptor — only in `describe().capabilities`.
  `person_detection` is that module (a person is a push event; no owned camera reports a param for
  it), and reading `details` alone therefore installed `eufy_detect_person` on nothing at all. So
  `capabilitiesFor` reads the events of a capability the device HAS but that no descriptor mentions
  straight off the module (`eventsOf`), and only then — where there IS a descriptor, its per-device
  event list still wins, or the `claim` narrowing above would be undone by a static list.

Two mechanisms make this cheap:

- **`eufy.on("event", …)`** is a catch-all firing for every semantic event with the payload tagged by
  `eventName`. One listener fans the lot to the registry — no listener per name, and no missed event
  when the SDK adds one.
- A generic **"any detection"** trigger (from Reolink) carries the type as a token, so a detection
  class added later works in Flows with no app release. The token is the name the detection is
  PRESENTED as, which is the same name its own card carries.
- **Two SDK events can be one detection here.** eufy's app has a single *Pet detection* switch, and a
  camera reports a pet under whichever id its family speaks — 3106, or the 3108-3110 the SDK names
  `dogDetected` because the wire genuinely distinguishes a dog, a lick and a poop. Two sensor rows and
  two cards behind one switch is a surface the vendor does not have, so `PRESENTED_AS` in
  `lib/detection.ts` folds the second into the first, in one place that the capability, the card, the
  card's filter and the generic card's token all ask. `eufy_detect_dog` is **retired**, not deleted —
  a shipped capability id never is.
- **And one SDK event can be two cards here**, which is the same problem from the other end.
  `personDetected` is `IDENTITY_PERSON_DETECTION` (3111), which names an enrolled face, AND a plain
  `FACE_DETECTION`, which says only that somebody is there — so "A person was detected" fires for the
  household and the stranger alike, and a Flow that should only greet the household cannot be built
  from it. The distinction survives in the PUSH (3111 carries the identity fields `personClaimFrom`
  reads; a bare face detection carries none), so `CLIENT_TRIGGERS` in `lib/flow.ts` declares "A known
  person was detected" and `fireTriggers` fires it alongside the event's own card when the push named
  somebody. The trigger twin of `CLIENT_CONDITIONS`, and meant to stay as short: a card there must
  ride a real event rather than invent an occasion to fire, and the generator writes it from the same
  table the runtime dispatches on. The unrecognised half already had a card — `strangerDetected` is
  3112 and is its own semantic event.

Detection triggers that carry a picture expose it as an **image token**, which is what makes "send me
a photo when someone is at the door" a two-card Flow.

### Conditions

Every boolean capability generates an `is on` / `is off` condition, and every capability with a named
domain an `is` / `is not` condition over a dropdown of that domain — no hand-written cards for either.
Hand-written conditions are only for what is not a capability: *is streaming*, *is a known face* (the
old app had this and it is genuinely useful).

### Value cards

A capability that holds a value rather than a switch gets the third kind of generated card
(`valueCapabilitiesForTile`), and what it gets depends on two independent facts:

- a **named domain** — an enum's labels, or a decoded set like a robot's `cleaning`/`docked`/`paused`
  — means a dropdown can be offered, so it gets the `is`/`is not` condition and a `<name> became …`
  trigger the device fires from `publish()`;
- being **writable** means it gets a `Set <name> to …` action: a dropdown where the domain is named, a
  number field with the property's own range otherwise.

Both ride the capability itself, exactly as the toggle cards do — the action writes it and runs the
listener the device already registered, the condition reads it back — so there is no second path to
the device. A plain unbounded number with no domain gets only the action: "is greater than" wants a
comparison this app does not model, and a trigger on every change of a raw reading is noise.

**A domain that is narrower on one device than on another is filled in per device.** Suction is the
case: the scale is global (`2` is Turbo on every RoboVac), while which levels a robot can be SET to
comes from that SKU's own data-point catalog — an X10 Omni's menu is four. A dropdown cannot say that:
its options live in the manifest and are identical for every device in the tile, so the set card
offered BoostIQ and MaxPro to a robot whose answer is to ignore them, on a fire-and-forget wire where
ignoring looks like success. So a value named in `DEVICE_DOMAINS` (`lib/capability-map.ts`) takes an
**autocomplete** on its set, condition and trigger cards instead — the one argument Homey fills at runtime with the card's own
device in hand — and the driver answers it from `suction().supportedLevels` on that unit
(`lib/value-domain.ts` decides, `EufyDeviceBase.valueChoices` reads). A robot whose catalog names no
range is offered the whole scale, exactly as the dropdown did. The condition and the trigger kept
their six-level dropdowns at first, on the reasoning that they ask what a robot REPORTS; once the
picker carried only the robot's own levels, a level it cannot hold was one those cards could never
match, so they take the same autocomplete. Their listeners unwrap the chosen row with `chosenValue`,
which also keeps a Flow built on the old dropdown — holding the bare id — working.

**The tile's own picker is narrowed by installing a different capability.** Narrowing it per device
with `setCapabilityOptions({ values })` was tried first and did not reach the tile: an X10 Omni's
picker went on listing all six levels while the set card beside it, filled from the same
`supportedLevels`, offered the right four. A picker renders its DEFINITION's `values`, so the
generator writes one definition per PREFIX of the scale (`domainVariants`: Quiet..Standard up to
Quiet..BoostIQ, five for six levels, each the base verbatim with fewer options), and the reconcile
installs the shortest one covering what the robot offers — `eufy_suction_suction_0_1_2_3` — replacing
the base or an earlier variant. Prefixes because catalog ranges start at Quiet: the SDK's T2351
fixture is `[0, 1, 2, 3]`, and `eufy-clean` (behind `com.eufylife.home`) drives every DP-158 robot
with exactly Quiet, Standard, Turbo, Max. A set with a gap still gets a picker holding every level it
offers; the gap is refused at the write
(`domainVariantId`, `supersededVariants` in `lib/capability-map.ts`). The Flow cards are still keyed
by the base id and find the variant through `variantBaseOf`. A robot that names no set keeps the one
it carries, so a start whose catalog fetch failed does not put six levels back.

The write is checked in one place, `writeBound`, because every route to the device passes through it:
a level this robot does not offer is refused whether it came from a Flow built months ago or from the
picker, which may still be carrying a level the robot reported and cannot be set to.

### Cards for another kind of device

`TILE_CAPABILITIES` is deliberately over-inclusive, and that is safe for a trigger (a card that never
fires) and not for a control. The `battery` capability owns both the universal power reads and a
camera's recording and solar settings, because those ride the same battery params — so a robot vacuum,
which carries `battery` for its charge level, was offered "Turn Record Auto Stop on or off". Those
properties are named in `TILE_SCOPED` with the tiles that may present them; it is a third axis beside
`WITHHELD` (never offered) and `TILE_HIDDEN` (offered, no tile button).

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
