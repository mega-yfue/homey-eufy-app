# homey-eufy-app

**One Homey app for the whole eufy ecosystem** — cameras, doorbells, HomeBases, locks, sensors, robot
vacuums, lawn mowers and lights — built on [`eufy-sdk`](https://github.com/mega-yfue/eufy-sdk).

> **Status: planning.** No app code yet. The plan lives in [`docs/plan/`](./docs/plan/) and is the
> thing to read and argue with first.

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

It also fixes the thing the old app openly cannot do — **live video on battery cameras**. See
[docs/plan/04-media.md](./docs/plan/04-media.md).

## Where it fits

| Repo | Role |
| --- | --- |
| [`eufy-sdk`](https://github.com/mega-yfue/eufy-sdk) | the host-agnostic library |
| **`homey-eufy-app`** | **this** — the Homey app, embedding the SDK directly |
| [`ha-eufy-sdk-bridge`](https://github.com/mega-yfue/ha-eufy-sdk-bridge) | the Home Assistant path: a WS + go2rtc daemon |

Homey Pro runs apps as Node processes on the hub, so unlike Home Assistant there is no bridge daemon
in the middle — the app holds the SDK client itself.

## The plan

Start at [`docs/plan/README.md`](./docs/plan/README.md) for the summary, the decisions and the two
open blockers. From there:

1. [Architecture](./docs/plan/01-architecture.md)
2. [Pairing & drivers](./docs/plan/02-pairing-and-drivers.md)
3. [Capabilities & Flows](./docs/plan/03-capabilities-and-flows.md)
4. [Media](./docs/plan/04-media.md)
5. [Migration](./docs/plan/05-migration.md)
6. [Roadmap](./docs/plan/06-roadmap.md)

## Disclaimer

Independent and unofficial, built for interoperability with eufy devices you own. **Not affiliated
with, endorsed by, or sponsored by Anker Innovations or eufy.** "eufy" and "Anker" are trademarks of
their respective owners and appear here only to identify the hardware this app talks to.
