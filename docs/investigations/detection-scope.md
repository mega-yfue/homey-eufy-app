# Which detections a camera actually has

**Where the work lands:** this repo for the Flow-card narrowing (built, below),
[`eufy-sdk`](https://github.com/mega-yfue/eufy-sdk) for the device fact the narrowing reads. The SDK
half is **not built**; this is the write-up of what it needs and what the wire already offers.

**Status: half shipped.** Every detection trigger card now carries the detection's own capability as
its device filter, so the Flow picker follows the reconcile. That already keeps a card off a device
whose tile-mate emits something it does not. It does **not** yet keep "A vehicle was detected" off a
standalone indoor camera, because the SDK currently tells the app that every camera emits every
detection.

## The report

A standalone Indoor Cam is offered **Vehicle detection** and **Dog detection** Flow cards. Neither
can ever fire on that unit: eufy's own indoor product has neither feature.

## Why the app believes it can

`lib/capability-map.ts` installs a detection capability from `describe().details[].events`
(`alarmIdsForEvents`), and the Flow generator declares one card per event a tile's capabilities can
emit. Both are correct readings of what the SDK says. What the SDK says is the problem:

| Layer | What it is scoped to |
| --- | --- |
| `CapabilityDescriptor.events` | `emitsOf(module)` — the capability **module's** static event list |
| `MOTION.detection` | `{ evidenceParams: [1011], modelHints: [/glass/i], codecs: ["camera"], deviceTypes: [MOTION_SENSOR, PIR_SENSOR_E20] }` |
| `PERSON_DETECTION.detection` | `{ codecs: ["camera"] }` |

Every detection this app renders is emitted by `motion` or `person_detection`, and both bind on the
`camera` codec alone. So `motion` binding at all is what puts `vehicleDetected` and `dogDetected` in
the manifest — the unit is never asked. An **evidence gate on the capability is not an evidence gate
on its events**, and detections are where that distinction bites: one module carries a dozen
independent features, and a camera has some of them.

## What the wire already offers

The params that say which AI classes a unit deals in are known, named and — for one of them — already
modelled:

| Param | Dictionary name | Modelled as | What it carries |
| --- | --- | --- | --- |
| **1298** | `aiDetectType` | `MOTION_MEMBERS.aiDetectType` (`kind: "bitfield"`, provenance `verified`) | `0x30000` enabled base, bit0 human recognition, bit1 human detection, bit2 **vehicle**, bit3 **pet** |
| **6045** | `indoorSetMotionDetectionType` | *dictionary only* | the indoor line's equivalent type selector |
| **1299** | `hbAiDetectType` | *dictionary only* | a separate simpler value (1), explicitly not the bitmask |

`AiDetectType` / `encodeAiDetectType` / `decodeAiDetectType` in `capabilities/motion.ts` already name
the bits, and the write is hardware-verified on a T8124.

Two separate ids for the same user-facing setting is itself the signal: an indoor camera reports
**6045** and an HB3-attached or outdoor camera reports **1298**, and a member installs only where its
param was reported. Which id a unit answers on therefore already separates the two families before
any bit is read.

The push-event enums say the same thing a second way. `IndoorPushEvent` has no `DOG_DETECTION` at
all; 3108/3109/3110 exist only on `HB3PairedDevicePushEvent`. The SDK's `motion` module maps all
three unconditionally.

## What the SDK change is

Scope an event mapping the way a capability's `detection` spec is already scoped, so
`emitsOf(module)` can be resolved against the device rather than returned flat:

- give `EventMapping` an optional gate of the same shape `DetectionSpec` uses (`evidenceParams`,
  `deviceTypes`, `codecs`), so `vehicleDetected` requires the vehicle bit's param and `dogDetected`
  requires the HB3-paired dog evidence;
- resolve it in `manifest.ts`'s `emitsOf(m)` — a one-argument helper today, but the
  `AvailabilityContext` it needs (`{ codec, model, capabilities }`) is already in scope at its only
  call site, where `readDescriptor` is handed the same thing;
- model **6045** beside `aiDetectType` so the indoor family has a member to be gated on.

The app then needs nothing further: `alarmIdsForEvents` stops installing the capability, and the
`$filter` this repo just added takes the card off the picker with it.

**Do not work around this here.** Reading a param id, or keying a table on a model code, is exactly
what `AGENTS.md` forbids — device truth is the SDK's, and the app is presentation. The narrowing
built in this repo reads only the SDK's own verdict (`details[].events`), which is why it gets better
for free when the verdict does.

## What is also missing, and is the same bug

`petDetection` (push 3106) is mapped **only** in the `doorbell` module, whose detection spec is
`{ modelHints: [/doorbell/i] }`. `IndoorPushEvent.PET_DETECTION` is the same 3106 and no module
decodes it for a camera-codec device, so an indoor camera's pet push reaches nothing: there is no
`eufy_detect_pet` capability and no pet trigger card on the `camera` tile, only the `dogDetected`
one that the unit cannot send. Moving 3106 to a device-gated mapping on `motion` closes it in the
same change.
