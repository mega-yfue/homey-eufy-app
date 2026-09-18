# 7 · Release

Everything publishing needs is in place. Two gates are not, and neither is code.

## Gates

**G1 — `@mega-yfue/eufy-sdk` on npm.** The app resolves the SDK from a sibling checkout while it is
unpublished (see `.npmrc`). A clean CI runner does not have that checkout and the App Store bundle
could not carry it, so `homey-app-publish.yml` assumes the published package and is blocked until it
exists. Nothing in the app changes when it lands — only the install step stops needing a sibling
build.

**G2 — verified against real hardware.** Every phase's exit criteria has a device-verified half that
none has met. The order below is roughly the order things are most likely to be wrong in.

## What to check first, and why

| # | Check | Why it is first |
| --- | --- | --- |
| 1 | Sign-in completes, including captcha and 2FA | Nothing else can be checked until it does. The template contracts — `pincode` handing over a digit array, `loading` firing `showView` — are taken from the old app's working code, not verified here. |
| 2 | The app and the phone app stay signed in together | The `openudid` fix is well-grounded in the SDK's own error text but untested. If it does not hold, the old separate-account advice comes back. |
| 3 | Devices pair into the right tile | The routing table is total and tested, but `TILE_CAPABILITIES` is hand-written; a device landing under the wrong tile means a row is wrong. |
| 4 | Capabilities look right on a real device | `describe().details` drives everything. A device reporting a property shape the mapper skips shows up as a missing control. |
| 5 | Flow triggers fire | Events are wired through one catch-all listener; a trigger that never fires means the event name or the scope table is wrong. |
| 6 | Live video | The largest assumption in the codebase: that `recordFragments()` yields the init segment first and then fragments carrying `{ data, duration }`. Documented contract, never run. |
| 7 | Widgets appear and populate | `homey.dashboards` is absent from the published types; the app logs and skips if the manager is not there. |

## Publishing

1. `npm run verify` — typecheck, the codegen checks, the tests, `homey app validate --level=verified`.
2. **Update Homey App Version** (Actions tab) — bumps the version and writes the changelog entry.
3. **Publish Homey App** (Actions tab) — needs `HOMEY_PAT` in repository secrets.
4. `npm run gen:post` — the post that tells users what they just got.

First submissions are reviewed against completeness. The imagery is now real rather than
placeholder — `npm run gen:assets` renders all 25 files from the same glyphs the driver icons use, so
the store listing, the device picker and the app icon cannot drift apart, and a colour change is one
line rather than twenty files.

Beyond those 25, a device is drawn with its own picture rather than its tile's — per-model line art
in `assets/icons/`, and a capability-derived placeholder glyph in `drivers/<tile>/assets/icons/`
where a model has none (see [02 · Pairing & drivers](./02-pairing-and-drivers.md)). Neither tree is
rendered by `gen:assets`; both are hand artwork, and adding a model is adding one file.

Every model in the SDK's registry that can be paired now has artwork — the security line per product,
vacuums, mowers and lights per family.

No product photography anywhere, and the 25 generated files plus both artwork trees are original
geometric silhouettes on the brand gradient — nothing lifted from the vendor.

The app icon and the app name are the exception, and a deliberate one. `assets/icon.svg` is the eufy
mark redrawn as a path, and the app is listed as **Anker Eufy**.

**The maintainer holds the rights to the name.** Recorded here because this section used to say the
opposite — there would be no eufy wordmark, the app being independent and unofficial — and because a
contributor or a reviewer who has not seen that settled would otherwise read the icon and the name as
something to undo. They are not. The rest of the imagery is unchanged and stays original work.

## The release post

The App Store changelog is one sentence, shown to someone already looking at the app. The people who
follow this app read a forum topic, so a release ends with a post there, and `npm run gen:post`
writes it from the two records the release already made: the `.homeychangelog.json` entry and the
commits between this version's tag and the one before it.

```
npm run gen:post                        the newest release, in English
npm run gen:post -- --version 0.9.1     a named release
npm run gen:post -- --lang nl           the post itself in another language
npm run gen:post -- --no-translations   without the collapsed other languages
```

The note and the sentences around it are translated — the entry written into `.homeychangelog.json`
in every language, the post's own three lines by `COPY` in `tools/release-post.ts` — so a Dutch reader gets a
Dutch post. Discourse, which the Homey Community forum runs, renders `[details="Nederlands"]` as a
collapsed section, so all twelve languages fit in one post instead of twelve.

**What comes out is a draft, and the commit list is why.** A commit log carries work no user can see —
a workflow fix, a document, an SDK bump — and nothing can tell those from the two lines that changed
what a device does. Trim it before posting; the subjects stay in English whatever `--lang` says,
because they are commit subjects rather than copy. `tools/release-post.ts` renders, and
`test/release-post.test.ts` holds the three translated lines to all twelve languages.

## Deprecating the old apps

Per [05 · Migration](./05-migration.md): do not unpublish. Mark drivers `deprecated: true` so existing
devices keep working while the driver disappears from *Add device*, category by category as this app
covers each.

Those two repositories are not this one, so the change is recorded here rather than made:

**`com.eufylife.security`** — add `"deprecated": true` to each of the 37 model drivers'
`driver.compose.json`, once cameras, doorbells, stations, sensors and keypads are verified here.

**`com.eufylife.home`** — add it to `drivers/Robovac/driver.compose.json`. The five series drivers
already carry the flag, so that app is one line from fully deprecated once vacuums are verified.

Both keep receiving fixes for at least one release cycle after this app covers everything.
