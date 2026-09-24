# A picker whose options only exist at runtime (the light's effect gallery)

**Where the work lands:** this repo for the picker, [`eufy-sdk`](https://github.com/mega-yfue/eufy-sdk)
for the model gate underneath it. Both are written up below.

> **2026-09-24 — evidence against the load-bearing link, from the suction picker.** The same mechanism
> — `setCapabilityOptions(id, { values })` on a manifest-declared enum — was used to narrow a robot's
> suction picker, and on hardware the tile kept listing all six levels of the manifest domain while
> the Flow card beside it offered the robot's four. That is check 1 below failing on a sibling
> capability. Suction now installs a separate generated definition per level set instead
> (`domainVariantId` in `lib/capability-map.ts`). The effect picker is untouched and still needs its
> own T8L02 run, but expect it to render the manifest's seed only.

**Status: built, and resting on one platform fact that has not been seen on hardware.** The
light-effect picker ships; the load-bearing question is whether Homey's frontend honours an enum capability domain
installed at runtime with `setCapabilityOptions`, rather than only the one in `app.json`. The
documentation says the option exists and the SDK says the setter exists; nobody here has watched the
two meet. **One run on a T8L02 settles it** — see *What to check on hardware*.

## The problem

A light's running effect is an id — `10474` — and the gallery that says `10474` is "Presidents Day" is
fetched per account at runtime (`listLightEffects`, which scans eufy's whole effect-id band). There is
no domain to declare in a capability definition and no `enumValues` to generate one from, which is
why this read shipped as a **text sensor** showing the resolved name, with the write living in a Flow
card whose autocomplete is filled from the same catalog.

A readout is not a control. Selecting an effect meant opening the Flow editor, which is not what a
person does to change the lights.

## What the platform actually offers

Three facts, all documented, and they compose:

| Fact | Since | Source |
| --- | --- | --- |
| `values` is a legal option on an **enum** capability — `[{ id, title: { en, … } }]` | Homey **v12.0.1** | Homey Apps SDK, *Capabilities* |
| `Device.setCapabilityOptions(capabilityId, options)` sets **one device's** capability options | SDK **3.0.0** | `homey-apps-sdk-v3-types@0.3.12`, `lib/Device.d.ts` |
| This app's `compatibility` is `>=12.9.0`, so the first is available to it | — | `.homeycompose/app.json` |

`setCapabilityOptions` is documented as *"an expensive method so use it only when needed"*, which is
why `syncCatalogOptions` compares the installed domain against the new one and writes only on a real
change. With an hour-long catalog cache that is once per app start, plus whenever an effect appears in
or disappears from the account gallery.

## What was NOT establishable from here

The docs site and the community forum are both unreachable from this environment
(`apps.developer.homey.app` and `community.homey.app` are blocked by the egress proxy), so the two
threads that ask this exact question — *"Custom capability Enum dynamic values"* and *"Changing enum
values in custom picker capability"* — were readable only as search snippets. Neither snippet
contained a conclusion.

The nearest evidence that runtime options reach the frontend at all is
[athombv/homey-apps-sdk-issues#348](https://github.com/athombv/homey-apps-sdk-issues/issues/348),
where an app sets a dimmer's `min` in `onInit` and the reported bug is that the mobile slider
**clamps it wrongly** — which only happens if the option arrived. That is suggestive for `min`. It is
not the same key, and it is not proof for `values`.

So the design is documented-composition plus one unverified link, stated rather than assumed. Per
this repo's own rule, a platform limit must be a documented limit before code branches on it; nothing
here branches on an inference, but the picker's usefulness does depend on the link holding.

### What to check on hardware

On a T8L02, with the app running and the light reporting an effect:

1. **Does the picker list the gallery?** Open the device. The log line `effect domain for
   eufy_smart_light_lightcloudeffectid: N entries` says the app installed a domain of `N`; the
   picker should offer the same `N`. If it offers only **None**, the runtime `values` are ignored and
   the frontend renders the manifest domain — the picker is then not viable and the honest fallback is
   the text readout plus the Flow card, i.e. revert to the shape before this change.
2. **Is the running effect shown by name?** If the domain took but `setCapabilityValue` validates
   against the manifest instead, the value is rejected and the picker stays blank. That failure is
   already logged once per capability by `publish` — `setCapabilityValue … rejected string "10474"`
   is the signature.
3. **Does selecting an effect apply it?** The write goes `select` → `runRawArg` →
   `smartLight().setEffect(10474)`. This half needs no new platform behaviour: it is the same call the
   Flow card already makes.

Record the answer here, and the buildable count from the log line, which is the first real
measurement of how long an account gallery is (the `MAX_EFFECT_OPTIONS` ceiling in `app.ts` is a guess
until then).

## The SDK gate this needs — a brief

**`smart_light.setEffect` is installed on every device in the `T8L0x` family, and refuses on all but
T8L02.** Its sibling `setColor` is gated properly and it is not:

```ts
// smart-light.ts — setColor, correct
setColor: method(
  ({ ctx, sink, read }) => (color: RgbColor): Promise<void> => { … },
  "…",
  (ctx) => CONFIRMED_COLOR_MODELS.has(modelKey(ctx.model)),   // ← the gate
),

// smart-light.ts — setEffect, missing it
setEffect: method(
  ({ ctx, sink }) => (lightId: number): Promise<void> =>
    CONFIRMED_EFFECT_MODELS.has(modelKey(ctx.model))          // ← checked at CALL time only
      ? sink.dispatch(presetCommand(lightId))
      : Promise.reject(new Error("light-effect write is verified only on T8L02…")),
  "…",
),
```

`bindMembers` installs a `method` member only when `installs(m, ctx)` passes, and `installs` consults
`available`; `describeBound` then reports what is actually on the bound object. So a gated method is
absent from `describe().details[].actions` and a caller can see it is unavailable, while an ungated
one is present and throws.

**Why it matters here:** this app's hard rule is that a control the SDK will not honour must never
reach a user, and the picker derives its writability from exactly that manifest —
`declaredActions(detail).has('setEffect')`. With the gate, a non-T8L02 light gets the picker read-only
and the write refuses with a reason. Without it, every light in the family gets a live picker and the
selection fails at the wire with the SDK's own message. **The app is already written for the gated
behaviour**, so nothing here changes when it lands.

**The fix** is to give `setEffect` the third argument `setColor` already has:

```ts
(ctx) => CONFIRMED_EFFECT_MODELS.has(modelKey(ctx.model)),
```

The runtime rejection should stay — it is the honest answer for a caller that reached the method some
other way — but it stops being the *only* signal. Note this also fixes the same latent hole in the
**Flow card**, which has always been offered on every light in the family for the same reason; the
card and the picker share the write.

Governed by the sibling repo's own `AGENTS.md`. After it lands: `npm run sync:sdk`, and no app change.

## What shipped in this repo

- `LOOKUPS` in `lib/capability-map.ts` stopped meaning "resolve this id to a name" and now means
  "this read's domain is a runtime catalog". Its shape went from a text sensor to an enum picker, and
  each entry names the verb that selects an entry (`setEffect`).
- `CATALOG_SEED` — the domain the definition ships, `[{ id: "0", title: "None" }]`. Homey renders an
  enum from its `values` and `tools/gen-capabilities.ts` refuses an empty domain, so the seed is the
  one id that is always meaningful: the light reports `0` when nothing is playing, and that state has
  to be publishable before any catalog arrives.
- `declaredActions` beside `callableActions`, because the two questions differ. `callableActions` is
  nullary-only — correctly, since a Flow card or a picker *value* carries no arguments — and
  `setEffect` reports `args: undefined` (the SDK publishes no argument spec for an id whose domain is
  runtime), so it is excluded. The selector is the case where the app supplies the argument itself, so
  the test that matters is whether the verb is installed at all.
- `syncCatalogOptions` and `select` in `lib/device-base.ts`: install the domain before publishing the
  value, and dispatch the picked id through the existing `runRawArg`.
- User-facing copy stays **light effect**, matching the SDK's own vocabulary for this gallery and the
  Flow card that has always used it.

### Two deliberate refusals in the write path

- **Picking "None" is refused**, with `error.no_effect_write`. `0` has to be in the domain so the
  reported state can be published, but no frame for *writing* it has been reversed — the SDK has no
  "stop the effect" verb. A refusal that says so beats a control that silently does nothing.
- **A device with no selector is refused**, with `error.action_unavailable`. The capability stays
  writable so the refusal can carry a reason, which is the same shape a command capability uses when
  its resolver reaches no verb for the value asked for.
