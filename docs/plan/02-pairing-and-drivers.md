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

…plus a tenth driver that is not a category at all — see [the catch-all](#the-catch-all-tile) below.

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

## The catch-all tile

Nine category tiles mean **nine trips through pairing** to add a mixed household: sign in, pick the
tile, wait for the list, add, repeat. Homey offers no way to shorten that from inside a pair session —
a session belongs to the driver that started it and `add_devices` can only add to that driver, so
"one list, many tiles" is not a thing a driver can do.

So there is a tenth driver, **`device` — "All eufy devices"**, that takes any of them. It accepts
exactly what the nine accept between them (`tileFor()` is the same table either way), and everything
a category tile gets from its manifest, this one gives each device at runtime:

| | The nine | The catch-all |
| --- | --- | --- |
| Homey `class` | static, from `driver.compose.json` | per device, `setClass()` from `HOMEY_CLASS` |
| Device class | the driver's `device.ts` | per device, `onMapDeviceClass()` |
| Capabilities | from `describe().details` | **the same** — mapped against the device's own category |
| Icon | model artwork, else the tile's glyph | **the same**, with the glyph staged through `/userdata` |
| Flow cards | the tile's row of `TILE_CAPABILITIES` | the **union** of all nine rows |
| Settings | the tile's own rows | only what EVERY eufy device has |

The last row is the one real cost, and it is structural rather than an oversight: Homey declares a
driver's Flow cards at build time and this driver's devices are not known until pairing, so its card
set has to cover every category. A card offered for a device that lacks the capability behind it
fails that device's own capability check when it runs — it does not do something unintended. What is
*not* over-inclusive is the device itself: its capabilities come from its own category, so a robot
vacuum paired here never grows a camera's controls. Two specs pin the surface to the union in both
directions, and a third proves no card id is shipped by two drivers — a shared id would install into
two compose files and fail validation.

### Why the settings row moved

Homey's **settings schema is static per driver and its capabilities are not**, and that one asymmetry
decides where every per-device control has to live. A `driverSettings` row accepts exactly `attr
children highlight hint id label max min pattern step type units value values zwave` — no `visible`,
no `hidden`, no `condition` — so every device in a driver shows every row its manifest declares, and
nothing at runtime can trim one. `Device` offers `getSettings`/`setSettings`, which move values, not
the schema.

On the nine category tiles that was bearable. On the catch-all it was wrong: a robot vacuum was being
shown a live-video source and a detection reset time. So the two controls that varied became
**capabilities**, which are reconciled per device from `describe().details` like everything else here:

| Was a driver setting | Is now | Installed when |
| --- | --- | --- |
| `liveVideo` | `eufy_live_video`, an enum picker | the unit reports `camera` or `rtsp` — the two accessors `setupVideo` tries |
| `detectionClearSeconds` | `eufy_detection_clear`, a slider | the unit latches a detection |
| `rtspUrl` | **stays a setting** | camera and doorbell tiles only |
| `deviceSn`, `stationSn` | stay settings | every device has them |

They are app-owned: no SDK property describes them, because they are choices about how this app
treats a unit rather than state it reports. `lib/preferences.ts` holds them and the same generator
emits them, exactly as `DETECTION_CAPABILITIES` in `lib/detection.ts` already worked. Homey's `desc`
field carries the copy the settings hint used to, which matters most for live video — the choice has
a real memory cost a person cannot be expected to guess at.

**`rtspUrl` could not move, and that is not an oversight.** It embeds the camera's current
credentials, and `WITHHELD` states that it must never become a visible capability: a tile sensor
would put a secret on screen and a permanent time-series of it into Insights. A settings label is the
deliberate exception. The consequence is that the catch-all does not carry it — so a camera paired
there has live video, snapshots and detections, and no copy-paste RTSP address. Pairing that one
camera through the Cameras tile is what gets it.

This is the same answer `Drenso/cloud.shelly` reached for the same reason: its one generic driver
carries three settings, all universal (`address`, `username`, `password`), and everything
device-specific is a capability added at runtime.

**No device can be added twice.** A serial is the identity, and the pair list leaves out anything this
app already has a device for **in any driver** (`lib/paired.ts`) — so a camera paired under Cameras is
not offered under All eufy devices, and the reverse. That has to be app-wide rather than per-driver,
because Homey gives a pair session no way to hand a device to another driver: the catch-all cannot
route a camera to the Cameras tile, it can only make its own. One serial as two Homey devices, with
separate Flows and settings and nothing saying they are the same camera, is the failure this prevents.

**A category tile is still the better choice for a household of one kind of device**, and both ways
stay available. `device` is a driver id and deliberately **not** a `Tile`: nothing classifies *into*
it, and a device paired there still has a category — the routing table answers it on every pass, with
the tile recorded in the store at pair time as the fallback for a unit the SDK cannot classify today.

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

**`navigation` belongs to exactly one view here, and that is `list_devices`.** The rule is not about
custom versus templated, which is what a first pass at this assumed: it is about whether the view
already has a control of its own. The custom views draw a Continue, and the `login_credentials` and
`pincode` templates bring their own submit — so a `navigation.next` beside any of them renders a
SECOND button that skips the thing the view exists to do. The credentials screen shipped showing
*Log in* and *Continue*, where Continue went to `loading` without signing in. Those four are moved on
by their handler (`advance`) or by their own script instead. `list_devices` keeps it, because there
Homey's button is the only one and that is the pattern the template is built for.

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
driver at build time, so ten drivers cost one file rather than ten. Compose looks pair and repair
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

A pairing entry may carry an `icon` of its own, and that is the only place a per-device icon can be
set. So `listDevices()` names one for every device it offers, from two tiers.

### Tier 1 — the model's own artwork

`assets/icons/<T-code>.svg` is line art of the actual product, keyed by the model code the cloud
reports. When a device's `describe().model` has a file, that file is its icon.

Homey resolves an entry's `icon` relative to `/drivers/<driver_id>/assets/`, so an app-level tree is
not reachable from a driver — except through **`/userdata`, the one documented exception**, which
exists so an app can place an icon at runtime and reference it while pairing (Homey ≥ 12.3.0; this
app's floor is 12.9.0). `lib/model-icon.ts` copies the model's file to `/userdata/icons/<T-code>.svg`
on first use and hands back that path. The alternative was copying 65 files into ten driver folders
at build time, because the bundle is read-only and a driver cannot reach outside its own assets.

The same exception carries **tier 2** for the catch-all driver, which owns no glyph set of its own:
`stageTileGlyph()` copies the category's file to `/userdata/icons/<tile>-<variant>.svg`. The staged
name carries the tile because the variant names collide on purpose — a camera's `battery` and a
doorbell's are different drawings of different products. A tenth copy of all twenty files would have
needed a generator and a CI check to stay honest; this needed neither.

**The identifier is not always a model code, and that is an SDK defect this repo works around.**
`DeviceManifest.model` is documented as the T-code, but the SDK assigns the cloud's `device_model`
field verbatim (`adoptIdentity`), and for some units that field carries the whole sixteen-character
serial — the T-code followed by the unit's own suffix. So the lookup resolves a serial to the longest
model code it starts with, requiring a long tail so a model code is never mistaken for a longer one's
prefix, and stages the file under the DRAWING's name so no serial is written to disk.

That is the one place in this repo that compensates for a device fact rather than trusting it, and it
goes when the SDK stops handing out serials. **The SDK defect is still open and the icon is the least
of it**: the same passthrough means such a unit misses its `MODEL_REGISTRY` row, falls through
`codecFromModel` to the classifier's `camera` default, and shows its serial where its product name
should be. The SDK's own `inferName` cannot be the fix as it stands — measured against the codes this
app ships artwork for, it returns nothing for `T8L00`, `T81A0`, `T8W11C` and `T8B0`, and truncates
`T8142-Z` to `T8142`.

Two things about this artwork are worth knowing before adding more:

- **Homey renders a device icon as a single-colour mask** — everything not transparent becomes one
  colour. Line art survives that and reads as the product; filled panels flatten to a silhouette.
  Rendered at the sizes Homey uses, all of the current set survive except **`T8030`**, which is drawn
  as solid panels.
- **Homey reads the path once, when the device is added.** New artwork reaches devices paired after
  the update, never the ones already on the tile, and there is no SDK call to change a paired
  device's icon. Re-pairing is the fix, which below 1.0 is an acceptable cost (`AGENTS.md`).

### Tier 2 — the placeholder glyph

A model with no artwork still gets a glyph rather than the tile's, and `lib/device-icon.ts` chooses
it the same way the routing table one level up chooses a tile: **the tile comes from the codec, the
glyph from the capabilities.** Ordered rules per tile, first match wins, a fallback that makes the
map total.

| Tile | Drawn as | From |
| --- | --- | --- |
| Cameras | pan-tilt / spotlight / battery / wired | `ptz`, then `light`, then `battery` |
| Doorbells | battery / wired | `battery` |
| HomeBase & hubs | hub / chime | neither `arming` nor `storage` → chime |
| Sensors | smoke / CO / leak / contact / motion / generic | the capability it senses |
| Robot vacuums | dock / robot | `vacuum_dock` |
| Locks, keypads, mowers, lights | one glyph each | nothing distinguishes them |

Three constraints shaped it, and each rules out an easier-looking design:

1. **No model table.** Tier 1 is keyed by model because it is artwork of a specific product; tier 2
   must not be, or a device released after this app ships has no glyph at all. It gets the right one
   because it reports `leak` or `ptz`, not because its model code was known at build time.
2. **Only distinctions the SDK evidences.** A rule may only test a capability in its own tile's row
   of `TILE_CAPABILITIES`, which `test/device-icon.test.ts` enforces. Locks, keypads, mowers and
   lights get one glyph each because nothing any of them reports separates one unit from another — a
   guess dressed up as a distinction is worse than a generic icon.
3. **Positive evidence, not omission.** A Chime is drawn as a chime because it reports neither guard
   mode nor storage, so a HomeBase that has not answered yet is still drawn as a hub. Stating it the
   other way round would demote a real hub on a slow pass.

These 20 glyphs are placeholder artwork, on the same 64 grid as the tile icons and painted with
`currentColor` so Homey themes them. The spec proves the table and the folder agree in both
directions — a variant with no file is a device with no icon, and a file no rule can reach is dead
weight.

### Where the artwork still has holes

Against the SDK's model registry, every model this app can pair now has artwork. The security line is
drawn per product; **vacuums, mowers and lights are drawn per family**, because that is the level at
which they differ to look at — a RoboVac G30 and a G40 are the same disc, while a string light and a
path light are not. Ten drawings cover sixty model codes:

| Drawing | Covers |
| --- | --- |
| `vacuum` | the round RoboVacs with no LiDAR turret — the C, E, G and numbered series |
| `vacuum-lidar` | a turret on top: the L, LR and X series |
| `vacuum-dock` | a plain robot beside its self-empty station — `G30+ SES`, `G35+`, `G40 Hybrid+` |
| `vacuum-lidar-dock` | turret and station — `LR30/35 Hybrid+`, `X8 Pro SES`, `L60 (Hybrid) SES`, `Clean X10 Pro Omni` |
| `mower` | all three mowers, which share a silhouette |
| `light-permanent` | Permanent Outdoor Light E120, and Permanent Outdoor Lights E22 and S4 |
| `light-string` | Outdoor String Lights E10 |
| `light-spotlight` | Outdoor Spotlights E10 |
| `light-pathway` | Outdoor Pathway Lights E10 |
| `light-floorlamp` | Indoor Floor Lamp E10 |

Each model code gets its **own file** even where two share a drawing, which is how the security
artwork is already organised — eight doorbell codes share one file there. The lookup keys off the
model code, so a file is the unit of replacement: better art for one model is one file, and it does
not disturb its siblings.

These ten are stroke-based line art rather than the solid 64-grid glyphs of the fallback tier, because
that is the language of the artwork they sit beside and it is what survives Homey's single-colour
mask. They are still placeholders — geometry, not product likeness.

One registry model has no artwork and needs none: **`T87A0`, the Smart Display E10**. Its codec is
`display`, which no tile claims, so it cannot be paired at all.

Fifty artwork files have no row in the SDK's registry, which is fine and needs no action: the
registry is a curated seed set, while the icon lookup keys off the model code the cloud reports, so
those files are used whether or not the SDK has anything else to say about the model.
