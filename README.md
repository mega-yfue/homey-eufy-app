# homey-eufy-app

**One Homey app for the whole Anker eufy ecosystem** — cameras, doorbells, HomeBases, locks, sensors, robot
vacuums, lawn mowers and lights — built on [`eufy-sdk`](https://github.com/mega-yfue/eufy-sdk).

> **Status: early build, now running on real hardware.** All nine drivers exist and validate against
> the Homey App Store's strictest `verified` level. On a Homey Pro 2026 with six cameras, a doorbell
> and two HomeBases: pairing, capabilities, Flows, detections, both images and live video all work.
> What is not settled is **memory** — an app is capped at 150 MB RSS and this one idles at 119, so the
> discretionary budget is ~31 MB and relaying a stream through the app spends most of it. See
> [docs/investigations/malloc-arenas.md](./docs/investigations/malloc-arenas.md). The plan lives in
> [`docs/plan/`](./docs/plan/).

### Running it

The SDK is not on npm yet, so the app depends on a **sibling checkout by path**. It must be built
before the app installs — npm copies the package as `npm pack` would, and the SDK publishes `dist/`
only.

```bash
git clone -b homey-app git@github.com:mega-yfue/eufy-sdk.git    # as a SIBLING of this repo
npm --prefix ../eufy-sdk ci && npm --prefix ../eufy-sdk run build

npm install          # copies the SDK in — see .npmrc
npm run verify       # typecheck + codegen checks + tests + homey app validate --level=verified
homey app run        # the Homey CLI runs `npm run build` (tsc) itself
```

`npm run dev` runs the publish workflow's build path in one go: a clean install and build of
`../eufy-sdk`, an install that re-resolves the SDK against that checkout, `bundle:native`, then
`homey app run`. Arguments after `--` go to `homey app run` (`npm run dev -- --remote`).

`homey-app` is the SDK's `beta-0.7.0` with open SDK pull requests merged in, so the app runs against
fixes that are still under review. The app ships against `beta-0.7.0` itself: clone that branch to
run exactly what the publish workflow bundles.

`.npmrc` sets `install-links=true`, which is load-bearing: without it npm **symlinks** the SDK, its
production dependencies never enter this app's `node_modules`, and `homey app run` fails in
`_copyAppProductionDependencies` with a list of missing packages. Copying it in also stops npm
treating the SDK as a workspace and demanding its devDependencies.

The SDK's WebRTC addon, `node-datachannel`, ships one optional package per platform, and npm installs
only the one for the machine running it. `postinstall` (`tools/bundle-native-binaries.ts`, or
`npm run bundle:native` by hand) unpacks all four Linux builds from the lockfile's pinned tarballs,
so a build carries them whichever OS it was made on. Every Homey app runtime is Linux: Homey Pro and
Self-Hosted Server (inside a Linux container on any host OS) are glibc on x64 or arm64, Homey Cloud is
musl. The other platforms get a manifest-only stub, apart from the one npm installed for your machine.

The musl builds are published with ~12 MB of debug info each. `npm run strip:native`
(`tools/strip-native-binaries.ts`) removes it with `llvm-strip` (`apt install llvm` or `brew install llvm`);
the publish workflow and `npm run dev:remote` run it, and it skips with a warning when `llvm-strip` is missing.

rebuild, drop the copy, reinstall it by its `file:` spec so the lockfile takes the ranges the SDK now declares — or the app keeps running the old build.
rebuild, drop the copy, reinstall — or the app keeps running the old build.

## Why a new app

Two apps exist today and both are being replaced:

| App | Scope | Drivers |
| --- | --- | --- |
| [`com.eufylife.security`](https://github.com/martijnpoppen/com.eufylife.security) | cameras, doorbells, HomeBase, sensors | **37 model drivers** |
| [`com.eufylife.home`](https://github.com/martijnpoppen/com.eufylife.home) | robot vacuums | 1 active + 5 deprecated |

One driver per model means every new eufy product is a code change, a new folder and a new release.
`eufy-sdk` classifies devices dynamically and reports a property manifest per device, so this app
inverts it: **one driver per user-facing category**, with each device's capabilities derived from what
the account actually reports. A device released after this app ships pairs the same way a known one
does.

It also fixes the thing the old app openly cannot do — **live video on battery cameras**, by two
routes: the camera's own RTSP where the station serves it, and a loopback relay where it will not (a
HomeBase 3 refuses RTSP outright). Both are verified on hardware. See
[docs/plan/04-media.md](./docs/plan/04-media.md).

## Where it fits

| Repo | Role |
| --- | --- |
| [`eufy-sdk`](https://github.com/mega-yfue/eufy-sdk) | the host-agnostic library |
| **`homey-eufy-app`** | **this** — the Homey app, embedding the SDK directly |
| [`ha-eufy-sdk-bridge`](https://github.com/mega-yfue/ha-eufy-sdk-bridge) | the Home Assistant path: a WS + go2rtc daemon |

Homey Pro runs apps as Node processes on the hub, so unlike Home Assistant there is no bridge daemon
in the middle — the app holds the SDK client itself.

## What exists

| | |
| --- | --- |
| `app.ts` | owns the one SDK client for the whole app |
| `lib/session.ts` | login state machine — credentials, captcha, 2FA, silent re-auth |
| `lib/identity.ts` | the app's own `openudid`, so it does not sign your phone out of eufy |
| `lib/routing.ts` | one total, testable table: SDK codec → pairing tile |
| `lib/device-icon.ts` | the placeholder glyph a device is drawn with, from its capabilities — so a leak sensor does not look like an entry sensor |
| `lib/model-icon.ts` | the per-model artwork in `assets/icons/`, copied into each driver's `assets/models/` so a pairing entry can reach it |
| `lib/capability-map.ts` | `describe()` → Homey capabilities, standard-first |
| `lib/preferences.ts` | the app's own per-device controls — capabilities, not driver settings, because Homey's settings schema is static per driver |
| `lib/device-base.ts` | capability reconciliation, writes, availability |
| `lib/driver-base.ts` | shared pairing and device listing |
| `tools/gen-capabilities.ts` | generates every custom capability from the SDK's own tables |
| `lib/capability-icon.ts` + `tools/gen-capability-icons.ts` | the glyph each custom capability is drawn with on a tile, vendored from Bootstrap Icons |
| `lib/flow.ts` + `tools/gen-flow.ts` | Flow triggers, one per SDK semantic event, plus a generic detection card |
| `.homeycompose/drivers/pair/*/index.html` | the two pair views Homey has no template for, shared by every driver |
| `tools/sync-pair-views.ts` | mirrors those into the repair tree, which Compose looks up separately, and clears up after a removed driver |
| `lib/region.ts` | the account's country — fetched live from eufy's region file, with an offline capture |
| `lib/platform.ts` | Pro vs Cloud, and the one place allowed to branch on it |
| `lib/rtsp-video.ts` + `lib/rtsp.ts` | live video: eufy's own RTSP, published on demand, proved before use, idle teardown, and ownership of the publish switch remembered across a restart |
| `lib/live-egress.ts` + `lib/annexb.ts` | the fallback live path: the P2P stream re-served over loopback HTTP — lazy, shared and lossy, so no video accumulates. Opt-in per camera |
| `lib/snapshot.ts` + `lib/ffmpeg.ts` | one keyframe to one JPEG, decoded in a child `ffmpeg` fetched once into `/userdata` |
| `lib/last-good-image.ts` | neither image is ever broken: a failed render serves the last good JPEG, or a placeholder |
| `lib/memory.ts` | what this process is using, on a host where `process.memoryUsage()` throws |
| `lib/camera-device.ts` | the event and snapshot images, and which of the three live paths a camera gets |
| `widgets/` | dashboard widgets: guard mode, robot vacuum (camera images use Homey's native image widget) |
| `tools/gen-widget-previews.ts` | draws each dashboard widget the picture it is offered with |
| `tools/probe-device.ts` | signs in and prints, per device, what `capabilitiesFor` makes of it — capabilities, hidden/withheld reads, and anything offered we do not render (`npm run probe:device`) |
| `drivers/*` | nine tiles, each a compose file and a one-line predicate |

Not built yet: room-selection for vacuums, recording, and talkback. Hardware validation is partial:
cameras, doorbells and stations have had a real pass; locks, sensors, vacuums, mowers and lights still
want one (`npm run probe:device` is the first check).

## Moving from the old apps

[docs/migration.md](./docs/migration.md) is the user-facing guide: what carries over, what has to be
rebuilt, and the order to do it in.

## The plan

Start at [`docs/plan/README.md`](./docs/plan/README.md) for the summary, the decisions and the two
open blockers. From there:

1. [Architecture](./docs/plan/01-architecture.md)
2. [Pairing & drivers](./docs/plan/02-pairing-and-drivers.md)
3. [Capabilities & Flows](./docs/plan/03-capabilities-and-flows.md)
4. [Media](./docs/plan/04-media.md)
5. [Migration](./docs/plan/05-migration.md)
6. [Roadmap](./docs/plan/06-roadmap.md)

## Third-party artwork

The glyphs in `assets/capabilities/` are [Bootstrap Icons](https://icons.getbootstrap.com/), used
unmodified under the MIT licence, which ships beside them in `assets/capabilities/LICENSE`. Every
other image in this repository is drawn here.

## Disclaimer

Independent and unofficial, built for interoperability with eufy devices you own. **Not affiliated
with, endorsed by, or sponsored by Anker Innovations or eufy.** "eufy" and "Anker" are trademarks of
their respective owners and appear here only to identify the hardware this app talks to.
