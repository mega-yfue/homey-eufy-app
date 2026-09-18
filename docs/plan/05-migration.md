# 5 · Migration

Two published apps are being replaced by one. Their users have working Flows, and Homey offers no
mechanism to move a device — or a Flow — between apps.

| Old app | Id | Scope | Drivers |
| --- | --- | --- | --- |
| Eufy Security | `com.eufylife.security` | cameras, doorbells, HomeBase, sensors | 37 model drivers |
| Eufy Clean | `com.eufylife.home` | robot vacuums | 1 active + 5 deprecated series drivers |
| **Eufy** (new) | `com.eufy` | **everything** | 8 category drivers |

## What cannot be carried over

Be honest about this in the App Store description and the migration guide, because the alternative is
learning it from angry reviews:

- **Devices must be re-paired.** A Homey device belongs to a driver in a specific app. There is no
  cross-app handover.
- **Flows must be rebuilt.** A Flow card references an app's card id. Changing app id breaks it.
- **Insights history does not transfer.** New device, new logs.

## What softens it

- **Same capability names wherever possible.** A Flow rebuilt against `alarm_motion` and
  `measure_battery` looks like the old one, because the old app used those too. The `CMD_*` / `NTFY_*`
  capabilities are the ones that change, and [03](./03-capabilities-and-flows.md) explains why they
  are worth losing.
- **Same trigger vocabulary.** `personDetected`, `doorbellPress`, `vehicleDetected` and the rest keep
  their meaning, so rebuilding is recognition rather than relearning.
- **Fewer cards to rebuild than it looks.** Most of the old `CMD_*` action cards become ordinary
  writable capabilities, which Homey exposes as generic "set a capability" actions — the Flow gets
  simpler, not just different.
- **Both apps can stay installed during the move.** Nothing conflicts; a user can pair one camera in
  the new app, rebuild one Flow, and take their time. Say this explicitly — it is the difference
  between "migration" and "migration weekend".

## Deprecating the old apps

Do **not** unpublish. Homey's `deprecated` flag on a driver keeps existing devices working while
hiding the driver from "Add device" — the Clean app already uses it on its five series drivers, so the
pattern is in-house and proven.

Sequence:

1. New app reaches feature parity for a category (see [06 · Roadmap](./06-roadmap.md) exit criteria).
2. Release the old app with `"deprecated": true` on that category's drivers, and a
   `README.txt` / app-store note pointing at the new app.
3. Old app stays published, receiving fixes only, for at least one full release cycle after the new
   app covers everything.
4. Retire.

Per-category deprecation matters: vacuums can be deprecated in the Clean app the moment the `vacuum`
driver ships, without waiting on mowers or lights.

## Naming and store presence

- **App id `com.eufy`** — it names the API the app speaks, not just the brand.

  The old apps are `com.eufylife.*` because they talk to eufy's older API on **`eufylife.com`**
  (`security-app.eufylife.com` and its regional variants). This app is built on `eufy-sdk`, whose
  auth, device and push surface is **`eufy.com`** — `mega-<region>`, `app-passport-<region>`,
  `app-openapi-<region>`, `app-push-<region>`. Different generation, different id.

  Not a perfectly clean split: the SDK still reaches the older data host
  `security-app-*.eufylife.com`, which runs its own key exchange. But everything that decides how a
  device is discovered, authenticated and driven now lives on `eufy.com`, which is what the id is
  naming.
- **Name: "Eufy"**, not "Eufy Security" or "Eufy Clean". The whole point is that it is one app.
- **Category** is an array; `["security", "appliances"]` covers the range, with `video` a candidate
  given live streaming is a headline feature.
- **Brand color** is `#005d8e` (rgb(0, 93, 142)) — the app's own mark, replacing the `#2a6185`
  carried over from the security app. It is what Homey tints the app with, and the accent the widget
  previews are drawn in.
- **Imagery is the product photography**, not a drawn mark, and `npm run gen:photo` cuts all of it
  with `tools/artwork.ts` saying what comes from where. The store image is a crop of the range shot
  (`assets/source/app-banner.png`); the device images are per-model renders from the SDK's device
  gallery, isolated on transparency and composited onto white. The maintainer holds the rights to
  both. Every driver has a photograph, and there is no drawn fallback behind them any more — the
  glyph renderer was removed once it had no driver left to draw, so a new driver needs an image made
  for it rather than one generated.
- The **disclaimer** the SDK carries applies verbatim to the app and belongs in `README.txt`:
  independent and unofficial, not affiliated with, endorsed by, or sponsored by Anker Innovations or
  eufy.

## Locales

The security app ships twelve languages; the Clean app ships two. Homey requires `en` and rewards the
rest. Carry the existing translations forward for every string that survives — they were paid for in
someone's time and most of the vocabulary is unchanged. New strings start `en` + `nl` and grow.
