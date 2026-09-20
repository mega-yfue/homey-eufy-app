# Which detections a camera actually has

**Where the work lands:** this repo for the Flow-card narrowing,
[`eufy-sdk`](https://github.com/mega-yfue/eufy-sdk) for the device fact the narrowing reads. Both
halves are built.

**Status: shipped, and resting on one thing no hardware here has confirmed.** A standalone camera
that does not report the AI-detection-type bitmask is no longer described as classifying vehicles, and
one that stands alone is no longer described as classifying dogs. Whether a given indoor camera
reports that bitmask is the open question — see *What to check on hardware*.

## The report

A standalone Indoor Cam is offered **Vehicle detection** and **Dog detection** Flow cards. Neither
can ever fire on that unit: eufy's own indoor product has neither feature. The same camera is offered
no **Pet detection** card, which it does have.

"Dog detection" was the deeper mistake of the two. eufy's app has **one Pet detection switch**, so a
second row and a second card for it is a surface the vendor does not have — see *One switch, one
card* below.

## Why the app believed it could

`lib/capability-map.ts` installs a detection capability from `describe().details[].events`
(`alarmIdsForEvents`), and the Flow generator declares one card per event a tile's capabilities can
emit. Both are correct readings of what the SDK said. What the SDK said was the problem:
`CapabilityDescriptor.events` was `emitsOf(module)` — the capability **module's** static event list.

Every detection this app renders is emitted by `motion` or `person_detection`, and both bind on the
`camera` codec alone (`MOTION.detection` also takes the two standalone sensor device types). So
binding `motion` at all is what put `vehicleDetected` and `dogDetected` in the manifest — the unit was
never asked. An **evidence gate on a capability is not an evidence gate on its events**, and
detections are where that distinction bites: one module carries a dozen independent features, and a
camera has some of them.

## Why the push id cannot answer it

The obvious signal is the wrong one. The AI-detection ids are declared verbatim across the families:

| Id | `DoorbellPushEvent` | `IndoorPushEvent` | `HB3PairedDevicePushEvent` |
| --- | --- | --- | --- |
| 3106 pet | ✓ | ✓ | ✓ |
| 3107 vehicle | ✓ | ✓ | ✓ |
| 3108–3110 dog | — | — | ✓ |

So the integer is the vendor's meaning for a classification, never a statement that a unit performs
it. `IndoorPushEvent` listing 3107 does not make an Indoor Cam a vehicle classifier; it makes 3107
mean "vehicle" if one ever arrives. Only the dog ids are genuinely family-exclusive.

## What the parameters say

| Param | Dictionary name | Modelled as | What it carries |
| --- | --- | --- | --- |
| **1298** | `aiDetectType` | `MOTION_MEMBERS.aiDetectType` (`kind: "bitfield"`, provenance `verified`) | `0x30000` enabled base, bit0 human recognition, bit1 human detection, bit2 **vehicle**, bit3 **pet** |
| **6045** | `indoorSetMotionDetectionType` | *dictionary only* | the indoor line's own type selector |
| **1299** | `hbAiDetectType` | *dictionary only* | a separate simpler value (1), explicitly not the bitmask |

1298 is the one signal a unit reports about itself that names vehicles at all, and its bits are
decoded live and confirmed against the app. **6045 was deliberately not modelled.** Its name is the
app's own constant (provenance `apk`) and its membership in `SECURITY_PARAMS` means a real device
reported it, but nothing here establishes what its *value* means — and the SDK's rule is not to ship a
guessed parameter as a typed getter. The gate does not need it: absence of 1298 is the evidence.

## What shipped in the SDK

`EventMapping` gained an optional `claim`, resolved per device when the manifest is built
(`emitsOf(m, reads, ctx)`):

- `codecs` — the families whose devices issue the id. All five AI rows claim `camera`.
- `reads` — member names whose installed getter is the evidence. `vehicleDetected` claims
  `aiDetectType`, which is the same evidence gate the typed read of that bitmask already answers to.
- `homeBaseAttached` — the topology an id belongs to. `dogDetected` claims a station parent, since
  3108–3110 are declared in no other vocabulary. Any station passes, not an HB3 specifically: the
  coarser test cannot lose a real detection. `Device.describe` states it from `stationSn`.

Fields AND rather than OR — a claim rules a family out rather than finding one more reason to say yes
— and, `codecs` aside, a fact the context does not carry rules nothing out.

**It narrows the description only.** The dispatch index is untouched, so a device that sends the push
still gets the event. That was not a judgement call: `decodeEvent` already refuses to gate a
single-claimant push on capabilities, *"detection is evidence-based and can under-report, so gating
every push on it would silently drop real events"*. Under-reporting what a device is expected to emit
is recoverable by a reconcile; dropping an event it did emit is not.

Pet moved too. `PET_DETECTION` (3106) was mapped only in the `doorbell` module, whose detection spec
is `{ modelHints: [/doorbell/i] }`, so a camera that is not a doorbell decoded nothing for it. It is
now a `motion` row. **Moved, not added:** a doorbell holds both capabilities, and a contested id it
matches twice emits one push as two events — which `decode-event.spec.ts` now holds.

## One switch, one card

The SDK is right to separate a pet (3106) from a dog (3108/3109/3110, with a lick/poop
discriminator): that is what the wire distinguishes, and an SDK carries what the wire says. eufy's own
app does not expose the split — one **Pet detection** switch governs it — so a camera that has the
feature reports it under whichever id its family speaks, and a caller rendering both gets two sensor
rows and two Flow cards for one thing the user can see.

`PRESENTED_AS` in `lib/detection.ts` folds `dogDetected` into `petDetection`, in the single place that
the capability (`alarmIdsFor`), the card (`triggerIdFor`), the card's filter (`detectionMarkerFor`)
and the generic card's token all ask. So a Flow built on "a pet was detected" fires whichever id the
camera speaks, and `hasTriggerCard` still answers true for the folded name — otherwise `fireTriggers`
would drop the event rather than route it.

`eufy_detect_dog` is **retired, not deleted**: Homey validates a device's whole capability array on
every add and every remove, so an id the app no longer defines fails the very `removeCapability` that
would clear it. It is frozen in `RETIRED` in `tools/gen-capabilities.ts` — without an icon, as every
retired definition is — and the reconcile sheds it from paired devices on the next connect.

## What shipped here

Each detection trigger card carries `$filter: capabilities=<its own detection capability>`
(`detectionCardFilter` in `lib/flow.ts`), the trigger twin of the `CAPABILITY_CARD_FILTER` that keeps
"Tilt up" off a doorbell. Homey narrows a card's device argument by capability and by nothing else,
and the marker is the capability the reconcile installed from the events the SDK describes — so the
Flow surface narrows exactly as far as the SDK's evidence does, and no further.

The tile tables stay over-inclusive on purpose. `TILE_CAPABILITIES` is what a *driver* may declare,
and the generator has no device in front of it; the filter is what resolves it per device. That is why
the `sensor` tile still declares a pet card that no sensor will ever be offered.

## Measured

Synthetic records through `Device.fromRecord` + `bindActions`, reading `describe().details[].events`:

| Device | Described detections |
| --- | --- |
| standalone camera, no 1298 | motion, pet, sound, crying |
| standalone camera, reports 1298 | + vehicle |
| station-attached camera, reports 1298 | + vehicle, dog |
| station-attached camera, no 1298 | + dog |
| standalone motion sensor | motion |

Those are the SDK's names. `dogDetected` reaches this app as a **pet**: one capability, one card, and
`alarmIdsForEvents(['petDetection', 'dogDetected'])` answers `['eufy_detect_pet']`.

And `decodeEvent` on push 3106 answers exactly one `petDetection` for a camera, for a doorbell, and
for a device holding both capabilities.

**No row names a person.** That is not the gate working; it is the follow-up below, and the table
recorded it a release before anyone read it that way.

## The person cards the narrowing then took away

**Status: fixed here.** Once each detection card carried `$filter: capabilities=<its own detection
capability>`, "A person was detected" and "An unrecognised person was detected" disappeared from the
Flow picker on every camera and doorbell — and existing Flows built on them lost their device. The
sensor rows and Insights for both had already gone, quietly, at the SDK bump before it.

The filter was right and the marker was unreachable. `eufy_detect_person` is installed from
`describe().details[].events`, and `person_detection` is in `details` on no device:

- `describeBound` walks the **bound objects** — `if (!obj) continue` — and `buildActions` builds one
  only for a module with `members` or `actions`: `if ((!m.actions && !m.members) …) continue`.
- eufy-sdk #123 ("carry only what is read") dropped `person_detection`'s two properties, correctly:
  no owned camera reports a detection-enable or detected-state param, and push events were already
  the capability's whole read surface. With them went its `members`, and with those its binding.
- So the capability is named in `describe().capabilities` and in no descriptor at all. Its
  `personDetected` and `strangerDetected` reached `alarmIdsForEvents` by no route, and the two
  capabilities were installed on nothing. `video`, `snapshot` and `storage` bind nothing either;
  `person_detection` is the only one of the four that emits an event, so it is the only one this
  cost anything.

`capabilitiesFor` now falls back to the module's own `events[].emit` (`eventsOf`) for a capability
the manifest names but no descriptor mentions. It reads no param and re-derives no device fact:
`describe().capabilities` is the SDK saying this unit has the capability, and the module is the SDK
saying what that capability emits. Scoped strictly to capabilities `details` does not mention, so
where there IS a descriptor its per-device list — the `claim` narrowing above — still wins.

`test/flow.test.ts` now asks the question the picker asks, per tile: build the maximal device the way
`describe()` builds a real one, **leaving out the capabilities that bind nothing**, and assert every
detection card's marker is a capability that device gets. That fails on the old code naming the card
and the marker.

The remaining honest gap is `strangerDetected`, whose only id is `HB3PairedDevicePushEvent
.STRANGER_PERSON_DETECTION`: a standalone camera is offered a card it probably cannot fire. That is a
`claim` for the SDK to make (`homeBaseAttached`, exactly as `dogDetected` does), not a gate to invent
here — see *What shipped in the SDK*.

## What to check on hardware

**Does an Indoor Cam report param 1298?** The gate turns on it, and nothing here can answer it. If it
does not, its vehicle card is gone, which is the intent. If it does, the card stays and the honest
next step is 6045: establish what its value means on a real unit, then claim `vehicleDetected` on the
absence of a vehicle bit in whichever selector the unit answers on.

`npm run probe:device` answers it directly: it runs a real account's devices through `capabilitiesFor`
and reports, per device, the detections it can fire. Serials and names are masked, so its output is
safe to paste into an issue.
