# 2 · Pairing & drivers

## The driver *is* the category

Homey's "Add device" screen shows one tile per **driver**. So the category list and the driver list
are the same list — there is no separate grouping mechanism to reach for. Eight tiles:

| Tile | Driver id | Homey `class` | SDK `codec` | Covers |
| --- | --- | --- | --- | --- |
| Cameras | `camera` | `camera` | `camera` | eufyCam, SoloCam, Indoor/Outdoor Cam, Floodlight Cam, Wall Light Cam |
| Doorbells | `doorbell` | `doorbell` | `camera` + `has("doorbell")` | Video Doorbell, battery and wired |
| HomeBase & hubs | `station` | `homealarm` | `station` | HomeBase 1/2/3, Chime |
| Locks | `lock` | `lock` | `lock` | Smart Lock, Smart Lock Touch, retrofit |
| Keypads | `keypad` | `remote` | `keypad` | Security keypad |
| Sensors | `sensor` | `sensor` | `sensor` | Entry, motion, leak, smoke, CO |
| Robot vacuums | `vacuum` | `vacuumcleaner` | `vacuum` | RoboVac / X / S / L / G / C, Omni |
| Lawn mowers | `mower` | `lawnmower` | `mower` | eufy robot mowers |
| Lights | `light` | `light` | `light` | eufy smart lighting (`smart_light`) |

`Codec` is a closed union in the SDK:
`station | camera | sensor | lock | keypad | vacuum | mower | light | printer`. Every codec above gets
a tile except **`printer`**, which is deferred — eufy's label printers have no sensible Homey class and
no demand. Naming it here rather than omitting it keeps the mapping total: nine codecs, eight tiles
from codecs, plus Doorbells split out of Cameras.

**`keypad` is its own codec**, not a sensor. An earlier draft folded it into the sensor tile; the SDK
disagrees, and so does the device — a keypad arms and disarms rather than reporting a measurement,
which is why it takes Homey's `remote` class.

The mower class question is **resolved**: Homey ships `lawnmower` (confirmed against `homey-lib`'s
class registry, which the CLI itself reads), so no `other` fallback is needed. `keypad` takes
`remote`, the closest standard class for a device whose job is arming and disarming.

### Why doorbells are their own tile

Homey's device `class` is a **static manifest field** — one value per driver, chosen at build time.
`doorbell` is a distinct class from `camera` and unlocks Homey's native doorbell handling. A single
`camera` driver covering both would have to pick one class for all of them. Splitting also matches
how people search: someone adding a doorbell looks for "Doorbell".

Everything else the two drivers do is shared — they extend the same base device class, and the
doorbell driver is `camera` plus the doorbell-press event and quick-response actions.

### Why HomeBase is `homealarm`, not `other`

The station owns **guard mode**, and Homey's `homealarm` class with the `homealarm_state` capability
(`armed` / `disarmed` / `partially_armed`) models exactly that, natively, with UI and voice support.
The old app built a custom `CMD_SET_ARMING` capability plus a custom `alarm_arm_mode` boolean and a
device setting to configure which modes counted — a lot of machinery to re-invent something standard.
Map eufy's guard modes onto `homealarm_state`, and expose the raw mode as a secondary enum capability
for the modes that do not fit the three standard values.

## Which tile a device lands in

Classification comes from the SDK, not from a model table. `describe()` returns `codec` (the device
family) and `capabilities` (a string list). The routing rule is:

```
codec === "camera" && dev.has("doorbell")   → doorbell
codec === "camera"                          → camera
codec === "station" | "lock" | "keypad"     → same-named driver
codec === "sensor" | "vacuum" | "mower"     → same-named driver
codec === "light"                           → light
codec === "printer"                         → not offered (deferred)
```

Two things this must get right — and the first is the opposite of what the bridge's comments suggest:

1. **The classifier never returns "unknown" — it defaults to `camera`.** `classify()` is documented as
   *always* returning a concrete codec, falling back to `"camera"` as "the most common eufy-security
   device and a safe read-only default". (`ha-eufy-sdk-bridge`'s `device-view.mjs` says the SDK
   downgrades a camera behind a HomeBase to `"other"` — that is stale: `Codec` on `beta-0.1.0` has no
   `other` member.)

   The consequence is a real one and it runs the other way: **an unrecognised device lands in the
   Cameras tile.** So the camera tile does not accept `codec === "camera"` alone — it also requires
   `has("camera") || has("video")`. A device that fell through to the default with neither is listed
   with a warning rather than offered as a camera, and `describe().source` (`"model"` | `"category"` |
   `"inferred"`) says how confident the classification was.

2. **An unrecognised device is still not an error.** It is logged and, where its capabilities suggest a
   better home, listed there — never a crashed pair session. Dynamic classification exists so a device
   released after this app shipped still pairs.

## The pair session

Homey's own view templates do the work — `login_credentials`, `loading`, `pincode`, `list_devices`,
`add_devices`, `done`. Only the captcha has no template, so it is the single custom view.

An earlier draft hand-wrote the credentials, captcha and 2FA screens as one custom view. That was a
mistake twice over: it rendered blank when its `data-i18n` lookups did not resolve, and a custom view
with a `navigation.next` gets Homey's own Continue button, so the flow could be walked straight past
an empty page. Templates bring their own layout, translations and validation.

The flow is a **router**, not a straight line, because a sign-in can demand a captcha, a 2FA code,
both, or neither:

```
country ──► login_credentials ──► loading ──┬──► captcha ──┐
                                    ▲       ├──► pincode ──┤
                                    └───────┴──────────────┘
                                            └──► list_devices ──► add_devices   (pair)
                                            └──► done                           (repair)
```

`loading` is the only view that decides where to go, and it decides from the session state alone —
one pure function, `nextPairView(state, mode)`, which is unit-tested against the composed manifest so
it cannot name a view the flow does not ship. Every challenge view returns to it. The alternative,
branching inside each view's navigation, spreads one decision across six files.

An already-signed-in app skips `login_credentials` entirely, so adding a second device costs no
sign-in.

**The country is asked first, and it is load-bearing.** An earlier draft dropped the field on the
belief that the SDK detects the region on its own. It does not, and the mistake is worth recording:

`estimate_domain` runs **before** login and is unauthenticated, so the cloud has no account to look
up — it answers from the country code alone (`ab: <country>`). The resolved shard then fixes the
passport host for the whole session (`app-passport-<shard>.eufy.com`), and **nothing later corrects
it**: there is no domain switch in the login response. A wrong country means the account is searched
for on the wrong one of the two shards (`eu-pr` / `us-pr`) and the sign-in fails with nothing in the
error to explain why.

So the country is a view of its own, ahead of the credentials — asking afterwards would be too late.
The list is fetched at pair time from **eufy's own published region file**
(`https://mysecurity.eufylife.com/region.json`) rather than maintained here, so it cannot drift from
what the vendor accepts. The shape is confirmed — `{ data: [{ name, phoneCode, code }] }`, 216
entries — but undocumented, so the parser stays tolerant of the other plausible wrappings and treats
`code`/`name` as the primary fields. `phoneCode` is ignored: it is for formatting a number, not for
routing, and eufy's own values are wrong in places.

`lib/region-fallback.js` is an offline capture of the same file, used only when it cannot be reached —
an empty dropdown would leave the user with no way forward at all. It reproduces eufy's values as
published, oddities included (Palestine is filed under `BL`, which is really Saint Barthélemy), because
those are the codes their cloud accepts; a test pins them so nobody tidies them up. `npm run
sync:regions` re-takes the capture, and it is deliberately not a CI gate — a stale snapshot is not a
failure, and CI cannot always reach the vendor.

Both custom views are **shared templates**, not per-driver files. Homey Compose resolves a view's
`$template` against `.homeycompose/drivers/pair/<id>/index.html` and materialises a copy into every
driver at build time, so nine drivers cost one file rather than nine. Compose looks pair and repair
templates up in separate trees with no way to point one at the other, so the repair copies are
generated from the pair ones by `tools/sync-pair-views.mjs`, with a `--check` mode in CI — two hand-kept
copies would drift, which is the whole failure this arrangement removes.

The captcha view writes every string as literal English in the markup and only **upgrades** it when a
translation resolves. A blank screen is the worst possible failure for a view the user must act on,
and that is exactly what the hand-rolled version produced.

## The account warning that does NOT have to stay

The old app's pairing screen says, in the username label itself, *"Use an extra Eufy admin account"*.
That advice is a workaround for the wrong diagnosis.

The eufy cloud binds an auth token to a **device identity**, not to the account alone. The SDK's own
contended-session error names both the cause and the fix:

> another client may be signed in with the same account and device identity, and each login displaces
> the other's session; **give each client its own `openudid`**

`openudid` is a `MegaClientConfig` option — "stable per-install device id (the auth token binds to
it)" — and it **defaults to a value derived from the email**. That default is precisely why two SDK
installs on one account fight: same email, same derived id, one session.

So the app generates its own `openudid` once, at first run, and persists it in app settings. Homey
then holds a session identity distinct from the phone app and from the HA bridge, and the three stop
kicking each other out.

Two consequences:

- **Drop the separate-account advice.** It solved a symptom at real cost to the user.
- **The `sessionExpired` event still matters**, because a token can expire for ordinary reasons. Silent
  re-login stays; it is just no longer the common path.

If `openudid` isolation does not hold up on a real account, the advice comes back — but it is a
finding to make, not an assumption to ship.

## Device identity

`data.sn` is the serial number: unique, immutable, and the key the SDK is addressed by. Everything
mutable — model, station serial, derived flags — goes in the device **store**, and anything the user
should be able to change goes in **settings**. An IP address is never device data.

## The icon a device is drawn with

Homey draws a paired device with its **driver's** icon. With nine tiles standing in for the whole
catalogue, that means a leak sensor, a smoke alarm and an entry sensor all show the same generic
sensor glyph — the cost of category tiles, paid on the one screen a person looks at most.

A pairing entry may carry an `icon` of its own, resolved relative to `/drivers/<driver_id>/assets/`,
and that is the only place a per-device icon can be set. So `listDevices()` names one for every
device it offers, and `lib/device-icon.ts` decides which.

The decision is the same shape as the routing table one level up, and follows the same rule: **the
tile comes from the codec, the glyph from the capabilities.** Ordered rules per tile, first match
wins, and a fallback that makes the map total.

| Tile | Drawn as | From |
| --- | --- | --- |
| Cameras | pan-tilt / spotlight / battery / wired | `ptz`, then `light`, then `battery` |
| Doorbells | battery / wired | `battery` |
| HomeBase & hubs | hub / chime | neither `arming` nor `storage` → chime |
| Sensors | smoke / CO / leak / contact / motion / generic | the capability it senses |
| Robot vacuums | dock / robot | `vacuum_dock` |
| Locks, keypads, mowers, lights | one glyph each | nothing distinguishes them |

Three constraints shaped it, and each rules out an easier-looking design:

1. **No model table.** A device released after this app ships gets the right glyph because it reports
   `leak` or `ptz`, not because its model code was known at build time. That is the whole premise of
   the app, and an asset list keyed by model would reintroduce exactly the drift the nine tiles
   replaced.
2. **Only distinctions the SDK evidences.** A rule may only test a capability in its own tile's row
   of `TILE_CAPABILITIES`, which `test/device-icon.test.ts` enforces. A lock and a mower get one
   glyph each because nothing either reports separates one unit from another — a guess dressed up as
   a distinction is worse than a generic icon.
3. **Positive evidence, not omission.** A Chime is drawn as a chime because it reports neither guard
   mode nor storage, so a HomeBase that has not answered yet is still drawn as a hub. Stating it the
   other way round would demote a real hub on a slow pass.

**Homey reads the path once, at add time**, and does not re-read it. A device that starts reporting a
capability later keeps the glyph it paired with; re-pairing is the fix, and below 1.0 that is an
acceptable cost (`AGENTS.md`). There is no SDK call to change a paired device's icon.

The glyphs live in `drivers/<tile>/assets/icons/<variant>.svg`, on the same 64 grid and painted with
`currentColor` like the tile icons, so Homey themes them. They are **placeholder artwork**: geometric
silhouettes in the house style, deliberately no product photography and no eufy wordmark, and every
one is a single file to replace when final art arrives. The spec proves the table and the folder
agree in both directions — a variant with no file is a device with no icon, and a file no rule can
reach is dead weight.
