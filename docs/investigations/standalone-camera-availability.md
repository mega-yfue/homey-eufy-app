# A camera that flaps offline every few minutes is being judged on a stamp that goes backwards

> Status: **understood, reproduced from the SDK's own source, and fixed in this repo.**

**Where the work lands:** this repo — `lib/availability.ts`. It could equally be fixed in
[`eufy-sdk`](https://github.com/mega-yfue/eufy-sdk) by making `lastSeenMs` monotone, and that would
be the better home for it; see [the SDK half](#the-sdk-half) at the end. The app-side fix stands on
its own either way, because which proofs of life count and how long silence is allowed to last is
already this app's opinion, not the SDK's.

## The report

One camera on an account goes unavailable in Homey over and over while every other device on the same
account is fine. The camera itself works — it answers in eufy's own app and it keeps reporting
detections. The owner's own reading: it is a **standalone** camera, so unlike the ones behind a
HomeBase its connection is not held open.

The diagnostic log carries the shape of it. Names below are placeholders; the timings are the real
ones.

```
19:02:35  [cam-a] unreachable — No report from this device for 5 days.
19:09:38  [cam-a] reachable again
19:09:39  [cam-a] unreachable — No report from this device for 5 days.
19:13:03  [cam-a] reachable again
19:22:05  [cam-a] unreachable — No report from this device for 5 days.
23:00:20  [cam-a] reachable again
23:02:36  [cam-a] unreachable — No report from this device for 5 days.
02:07:18  [cam-a] reachable again
02:12:36  [cam-a] unreachable — No report from this device for 6 days.
```

Two things in there are worth more than the rest.

**Every "unreachable" is preceded by a "reachable again".** Both lines are logged only on a
transition, so the app really did compute "reachable" at each of those moments — it was not one
verdict being logged repeatedly.

**The reachable windows are minutes, and they vary** — 1 second, 9 minutes, 2 minutes, 5 minutes.
A device that had genuinely reported would stay inside the camera budget for the next two days, not
for the next 90 seconds. So the stamp the verdict was computed from was not advancing and staying
advanced. It was moving forward and then falling back.

## The mechanism

`lastSeenMs` has two writers in the SDK, and the second one undoes the first.

1. **The cloud half.** `DeviceRegistry.getDevices()` rebuilds its device records from the account
   list response, and each record's `lastSeenMs` is `lastSeenMsOf(paramUpdatedAt)` — the newest
   `update_time` across that device's cloud PARAMETERS. The SDK's own connectivity doc is explicit
   that this "moves slowly … minutes rather than seconds".

2. **The realtime half.** `DeviceRegistry.applyRealtimeParams()` sets `dev.lastSeenMs = Date.now()`
   when the device reports over its realtime wire, and `EufyMega` then emits `deviceState` carrying
   it. That is a true, present-tense proof of life.

The second writes into the record the first is holding. So the next cloud refresh — `getDevices()`,
which rebuilds the whole list — **throws the realtime stamp away** and puts the parameter timestamp
back. The SDK's own poll spec names this in passing: *"a realtime report stamps `lastSeenMs` on the
record the baseline holds."*

On most devices that is invisible, because both values are well inside the budget and the verdict is
the same either way. It is only visible where the two values fall on **opposite sides** of the
threshold — which is what a standalone camera with a static cloud record gives you. Its cloud
parameters are settings nobody has touched in five days; its realtime wire reports several times an
hour. `lib/availability.ts` allows a camera two days of silence, so:

| | stamp the app read | verdict |
| --- | --- | --- |
| a realtime report lands | `Date.now()` | reachable |
| the next cloud refresh | 5 days ago | unreachable |

That is the flap, exactly, and it explains the varying window length: the window is however much of
the cloud poll cycle was left when the realtime report happened to arrive.

Both halves of the app cooperate in making it visible. `app.ts` refreshes every device on a 30-second
timer and each refresh ends in `updateAvailability()`, so the fallback is noticed within half a
minute of the poll that caused it; and the SDK emits `deviceState` on every realtime report, which
reaches the same method through `onEufyState`. Neither is wrong. They are just both reading a value
that is allowed to go backwards.

## The fix

`lib/availability.ts` gains `everAlive()`, and `lib/device-base.ts` keeps its answer per device: the
threshold is applied to the newest moment the device has been known alive over the life of the
process, not to whichever stamp happens to be readable this second.

This is the same move `lastAlive()` already makes across SOURCES, extended across TIME, and it is
sound for the same reason: every stamp is a POSITIVE observation, so a later one can only add to what
is known and never withdraw it. Nothing about a stale cloud parameter contradicts a realtime report
that arrived four minutes ago.

It does not make a dead device look alive. A device that has genuinely gone away stops producing
stamps of either kind, the remembered one ages past its codec's budget, and it goes unavailable on
schedule — `test/availability.test.ts` holds that case beside the flap. A stamp from the future is
clamped to now rather than remembered, because that one WOULD stick.

**What it does not fix.** The remembered stamp is in memory, so a restarted app starts from the cloud
value again and a camera in this state is briefly unavailable until its first realtime report — up to
one cloud poll cycle. That is honest rather than ideal: with no history and a cloud record five days
old, the app genuinely does not know. Persisting it per device would close the window, and is worth
doing only if the restart flap is what people actually notice.

## The indoor cam: a proof the app had and never asked for

A mains indoor cam reported "unavailable" while it streamed. It lands in the gap the section above
names. Its cloud params are settings, with no battery or signal reading to move them. It also
reports over the realtime wire only when something happens. So after a restart, or across a quiet
couple of days, the only stamp the app had was a stale one.

The proof was already there. The SDK warms a wired standalone camera's P2P session at login and
keeps it open, because a standalone camera is its own station (`stationSn === sn`). A connected
session is proof in the present tense that the device finished a handshake. `lib/station-liveness.ts`
already read that proof, but `updateAvailability()` asked for it only for codec `station`, so a
HomeBase got it and a standalone camera never did. `answersForItself()` now asks for it for every
device that is its own station. A camera behind a HomeBase still does not get it, because a session
to its HomeBase proves the HomeBase and says nothing about the camera.

What still does NOT count, on purpose. A successful HTTP call proves the eufy cloud answered, not
the device. A command that got an acknowledgement is not counted either: a HomeBase can acknowledge
for a camera it relays to. The absence of a session is never read as evidence of anything, since
sessions open on demand.

## The SDK half

The better fix is one line further up: `lastSeenMs` means "when was this device last seen", and a
value with that name should never go backwards. Having `getDevices()` carry forward the previous
record's `lastSeenMs` when the rebuilt one is older would fix every consumer at once, and would make
`everAlive()` here a no-op rather than a correction. Filing it there does not make the app-side
memory wrong — it is the app that owns how long silence may last, and taking the newest observation
is part of the same judgement.

## Seen in the same log, and NOT this

The same capture carries three `setCapabilityValue` rejections on a different camera:
`soundDetectionType = 256`, `nightVision = 3`, `streamingQuality = 4`, each against a generated enum
that does not list the value. Those are a capability-domain question — what values the property can
actually take on that hardware — and the domains come from the SDK's `CAPABILITY_MODULES` via
`npm run gen:capabilities`. They land in `eufy-sdk`, not here, and have nothing to do with
availability.
