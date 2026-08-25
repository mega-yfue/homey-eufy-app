# 2 · Pairing & drivers

## The driver *is* the category

Homey's "Add device" screen shows one tile per **driver**. So the category list and the driver list
are the same list — there is no separate grouping mechanism to reach for. Eight tiles:

| Tile | Driver id | Homey `class` | Covers |
| --- | --- | --- | --- |
| Cameras | `camera` | `camera` | eufyCam, SoloCam, Indoor Cam, Outdoor Cam, Floodlight Cam, Wall Light Cam |
| Doorbells | `doorbell` | `doorbell` | Video Doorbell (battery and wired, dual-lens included) |
| HomeBase & hubs | `station` | `homealarm` | HomeBase 1/2/3, Chime, and any station-role device |
| Locks | `lock` | `lock` | Smart Lock, Smart Lock Touch, retrofit locks |
| Sensors | `sensor` | `sensor` | Entry Sensor, Motion Sensor, Keypad |
| Robot vacuums | `vacuum` | `vacuumcleaner` | RoboVac / X / S / L / G / C series, Omni |
| Lawn mowers | `mower` | `other` ⚠️ | eufy robot mowers |
| Lights | `light` | `light` | eufy smart lighting |

⚠️ **Verify before Phase 4:** Homey's device-class list must be checked for a mower/lawnmower class.
If one exists, use it; `other` is the honest fallback and costs only the class-specific UI affordances.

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
codec === "station"                              → station
codec === "camera" && caps.includes("doorbell")  → doorbell
codec === "camera" || caps.includes("video")     → camera
codec === "lock"                                 → lock
codec === "sensor"                               → sensor
codec === "vacuum"                               → vacuum
codec === "mower"                                → mower
codec === "light"                                → light
```

Two things this must get right, both learned from the bridge:

1. **A camera behind a HomeBase can report a downgraded family.** `device-view.mjs` notes the SDK
   downgrades such a camera to `other`, which is why the bridge keys on *capabilities* rather than
   `codec` alone. Do the same here: `capabilities.includes("camera" | "video")` is the reliable test.
2. **An unrecognised device is not an error.** A device matching no rule is listed under the tile
   whose capabilities it best matches, or omitted with a log line — never crashes the pair session.
   The whole point of dynamic classification is that a device released after this app shipped still
   pairs.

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

## The account warning that has to stay

The old app's pairing screen says, in the username label itself, *"Use an extra Eufy admin account"*.
That is not decoration — the eufy cloud allows **one active session per account**, so signing Homey in
with the same account you use on your phone means the two keep kicking each other out.

Keep the guidance, but move it out of the field label and into proper copy on the login view, where
it can be a sentence instead of a parenthetical. This is the single most common source of "it keeps
logging out" reports on the old app, and it deserves better than a label.

## Device identity

`data.sn` is the serial number: unique, immutable, and the key the SDK is addressed by. Everything
mutable — model, station serial, derived flags — goes in the device **store**, and anything the user
should be able to change goes in **settings**. An IP address is never device data.
