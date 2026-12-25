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

### One device, one driver

There is no "all devices" tile, and there was one briefly. It could not do what it looked like it did:
Homey gives a pair session no way to add a device to a driver other than its own — `ManagerDrivers`
offers `getDriver` and `getDrivers` and nothing that creates a device, and a pairing entry has no
field naming one — so a tile accepting everything cannot route a camera to Cameras. It can only make
its own device. One serial then exists as two Homey devices, with separate Flows, separate settings,
and nothing on either saying they are the same camera.

What survives from it is the rule that prevents that in general: the pair list leaves out any serial
this app already has a device for **in any driver** (`lib/paired.ts`), not just in the asking one. The
nine tiles are mutually exclusive so they cannot collide today, but a device the SDK reclassifies
between pairings — a camera that starts reporting `doorbell` — would otherwise be offered a second
time under its new tile.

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
*Log in* and *Continue*, where Continue went to `loading` without signing in. The custom views move on
by their own script. The two templates call `Homey.nextView()` once their handler answers `true`: the next
entry of the array, counted from the view that is current **when the answer lands**. So their handlers must
not push a view themselves, or a slow answer steps past the code field. `list_devices` keeps it, because there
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
it cannot name a view the flow does not ship. The captcha view returns to it; `pincode` moves to the view
after it, which makes the same decision while the sign-in is unfinished. The alternative,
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
generated from the pair ones by `tools/sync-pair-views.ts`, with a `--check` mode in CI — two hand-kept
copies would drift, which is the whole failure this arrangement removes.

The captcha view writes every string as literal English in the markup and only **upgrades** it when a
translation resolves. A blank screen is the worst possible failure for a view the user must act on,
and that is exactly what the hand-rolled version produced.

## The account warning that does NOT have to stay

The old app's pairing screen says, in the username label itself, *"Use an extra Eufy admin account"*.
That advice is a workaround for the wrong diagnosis.

The eufy cloud binds an auth token to a **device identity**, not to the account alone. The SDK's own
contended-session error names both the cause and the fix:

> another client signed in on this account keeps displacing this session — the cloud holds about one
> session per account and device identity, so each login ends the other's; where the other client is
> another SDK install, **give each its own `openudid`**

`openudid` is a `MegaClientConfig` option — "stable per-install device id (the auth token binds to
it)" — and it **defaults to a value derived from the email**. That default is precisely why two SDK
installs on one account fight: same email, same derived id, one session.

So the app generates its own `openudid` once, at first run, and persists it in app settings. Homey
then holds a session identity distinct from the phone app and from the HA bridge, and the three stop
kicking each other out.

Two consequences:

- **Drop the separate-account advice.** It solved a symptom at real cost to the user.
- **The `sessionExpired` event still matters**, because a token can expire for ordinary reasons. Silent
  re-login stays; it is just no longer the common path. It re-logins at the rate the rejection asks for
  — `SessionExpiredError.retryAfterMs`, the remainder of the SDK's own hold-off on replacing a token —
  and not on the app's short ladder, which answered a displaced session with a login every five seconds
  for as long as the app was up. See
  [`session-displacement.md`](../investigations/session-displacement.md).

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

Homey resolves an entry's `icon` relative to `/drivers/<driver_id>/assets/`, and a driver cannot reach
outside that folder. So `npm run gen:model-icons` copies each drawing into `assets/models/` of every
driver a device of that model can be paired under — read off the routing table, so a camera code lands
in the camera and doorbell drivers — and `lib/model-icon.ts` hands back `/models/<T-code>.svg` when
that driver's copy exists. The copies are generated and CI-checked like the other generated trees.

They are in the bundle because the bundle is the only place that exists everywhere this app runs.
Staging a copy into `/userdata` at pairing time — the earlier design — does not work on **Homey Cloud,
which has no `/userdata`**, so every Cloud device was drawn with its driver's icon. Devices paired on a
Homey Pro under that design keep their `/userdata` path until re-paired.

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
path light are not. Seven drawings cover sixty model codes:

| Drawing | Covers |
| --- | --- |
| `vacuum` | every RoboVac, whatever its shape — the C, E, G, L, LR, S and X series, and the Omni |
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
