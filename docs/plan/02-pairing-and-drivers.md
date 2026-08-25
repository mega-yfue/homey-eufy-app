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

One login for the whole app; each tile filters the same device list.

```
┌──────────────┐   already authenticated?   ┌──────────────┐   ┌─────────────┐
│  (tile tap)  │ ─────────── yes ─────────► │ list_devices │ ─►│ add_devices │
└──────┬───────┘                            └──────────────┘   └─────────────┘
       │ no
       ▼
┌──────────────┐    ┌─────────┐    ┌──────────┐
│  login_eufy  │ ─► │ captcha │ ─► │   2fa    │ ──► (list_devices)
└──────────────┘    └─────────┘    └──────────┘
      (custom credentials view)  (both conditional)
```

- **`login_eufy`** — a custom view, not the `login_credentials` template, because the eufy flow needs
  a country selector alongside e-mail and password, and needs to hand back a challenge rather than a
  boolean.
- **`captcha`** — a custom view showing the challenge image the SDK returns as a data URI, with a
  "new image" affordance mapped to the SDK's re-trigger.
- **`2fa`** — the `pincode` template fits; the SDK reports which method was used so the copy can say
  where the code went.
- **`list_devices`** — the standard template. Entries are built from `describe()`:

  ```js
  {
    name: m.name,                 // owner's device name, falling back to modelName
    data: { sn: m.sn },           // serial: unique and immutable — never an IP
    store: { model: m.model },    // mutable/derived facts live here
    capabilities: mapCapabilities(dev),   // derived per device — see 03
  }
  ```

  Filtered to the tile's category, and **devices already paired are excluded**, which the old app
  did not do and which generates a steady trickle of duplicate-device support questions.

- **Repair** re-runs `login_eufy` → `captcha` → `2fa` only. Repair exists for the case that actually
  happens: the account session was invalidated and needs new credentials or a fresh code.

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
