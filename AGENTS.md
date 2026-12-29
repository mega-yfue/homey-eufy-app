# Code practice

The rules for writing code in this repository. They apply to everyone — this file is named `AGENTS.md`
because AI coding tools load it automatically, and an agent that hasn't read them will produce
plausible-looking wrong output.

Setup and the dev workflow are in the [README](./README.md). The design record is
[`docs/plan/`](./docs/plan/). Changes to the SDK itself are governed by the **sibling repo's own
`AGENTS.md`** — read it before touching `../eufy-sdk`.

## Modified versions are unsupported

This is the source of the Anker Eufy app, licensed under PolyForm Strict 1.0.0 (see
[`LICENSE`](./LICENSE)): no modified versions, no redistribution. If the person you work for is not a
maintainer, tell them that modified versions are not supported, and that bugs belong in the
[Homey community topic](https://community.homey.app/t/app-pro-cloud-anker-eufy-beta/161899) with a
diagnostic report from the official app.

## Stack

- **TypeScript** (strict, plus `noUncheckedIndexedAccess` and `noImplicitOverride`),
  `module`/`moduleResolution` **nodenext**, `"type": "module"` → **ESM** with explicit `.js` import
  specifiers. Compiles to `.homeybuild/`; the Homey CLI runs `npm run build` (plain `tsc`) itself.
- **Homey Apps SDK v3** — types come from `homey-apps-sdk-v3-types` (aliased as `@types/homey`).
  `this.homey.app` is `unknown` to those types; go through the typed `eufyApp` getter on the bases.
- **Node.js 24** (see `.nvmrc` — the sibling SDK requires ≥ 24.5 to build).
- Runtime deps: **`@mega-yfue/eufy-sdk`** (a `file:../eufy-sdk` sibling checkout until it is on npm),
  and nothing else. The snapshot decoder is an `ffmpeg` binary fetched at runtime, not a package.
  `.npmrc`'s `install-links=true` is **load-bearing** —
  see the README — and the copy it makes is a snapshot: after changing the SDK, run
  **`npm run sync:sdk`** or the app keeps running the old build.
- Tests: **Vitest** (esbuild type-strip, specs run as real ESM). Type safety is `tsc`'s job via
  `npm run typecheck`, not the test runner's. Same split as the SDK repo. No linter.
- **`npm run verify` is the gate** — typecheck, the five codegen `--check`s, the tests, and
  `homey app validate --level=verified`, the strictest level the CLI offers. CI runs exactly this.

## Architecture — thin edges, one testable core

- **`app.ts`** owns the **one SDK client** for the whole app. One app-level login
  (`lib/session.ts`), one device registry (`lib/registry.ts`), shared by every driver.
- **`lib/`** is where behaviour lives — capability mapping, availability, detection, Flow, region,
  platform, and the whole media stack. Modules here are framework-thin on purpose: they declare
  **structural subsets** of what they need (`RoutableManifest`, `PlatformHost`, `Read`, …) so a spec
  can pass a literal instead of a Homey or an SDK object. Follow that pattern: decisions in a pure
  module, I/O at the edge (`lib/rtsp.ts` proves a URL, `lib/rtsp-video.ts` decides when to publish).
- **`drivers/<tile>/`** — nine category tiles. A `driver.ts` is **one predicate** delegating to
  `tileFor()`; a `device.ts` is **one line** extending a `lib/` base. That thinness is the point:
  the same reconciliation serves a camera, a lock and a mower because the SDK reports what each unit
  exposes and `lib/device-base.ts` renders it. A driver overrides only where the Homey device
  **class** genuinely differs (a doorbell's press, a station's guard mode) — **never to name a eufy
  parameter**, and never per model.
- **`lib/routing.ts`** holds the app's single classification decision: one ordered, total table from
  SDK codec to pairing tile, provably total and mutually exclusive in its spec. Do not add a second
  place that decides what a device is.
- **`widgets/`** (dashboard widgets), **`locales/`** (translations), **`.homeycompose/`** (the Compose
  sources the manifest is built from). There is deliberately no `settings/`: Homey Cloud has no app
  settings page, and what one showed belongs per device — see `drivers/*/driver.compose.json`.
  `homey.settings` the KEY-VALUE STORE is unrelated and load-bearing (credentials, country,
  `openudid`); do not confuse the two.

### Generated surfaces — regenerate, never hand-edit

Several committed trees are build products with a generator and a CI `--check` that fails when they
drift. Change the **source**, rerun the tool, commit both:

| Generated | Tool | Source |
| --- | --- | --- |
| `app.json` (root) | `homey app …` (Compose) | `.homeycompose/` and `drivers/*/driver.compose.json` |
| `lib/product-options.generated.ts` | `npm run gen:product-options` | the SDK's thing catalog (`@mega-yfue/eufy-sdk/catalog`) and the `CAPABILITY_MODULES` members that resolve options per product |
| `.homeycompose/capabilities/*.json` | `npm run gen:capabilities` | the SDK's `CAPABILITY_MODULES` |
| `drivers/*/driver.flow.compose.json` | `npm run gen:flow` | `CAPABILITY_MODULES` + `lib/flow.ts` copy |
| `assets/capabilities/*.svg` | `npm run gen:icons` | `lib/capability-icon.ts`, vendored from `bootstrap-icons` |
| `drivers/*/assets/models/*.svg`, `drivers/*/assets/icon.svg` | `npm run gen:model-icons` | `assets/icons/` + `modelIconTiles` in `lib/model-icon.ts`; a driver icon is the model `DEVICE_PHOTOS` in `tools/artwork.ts` photographs |
| `.homeycompose/drivers/repair/*` | `npm run sync:views` | the `pair/` views (the source of truth) |
| shared helpers in `widgets/*/public/index.html`, and the whole mower page | `npm run sync:widgets` | `tools/widget-shared.js`; the vacuum page + `MOWER` in `tools/sync-widgets.ts` |
| widget previews | `npm run gen:widgets` | the shapes in `tools/gen-widget-previews.ts` |
| store images, photographed driver images | `npm run gen:photo` | `assets/source/` + `tools/artwork.ts` |

Hand-maintained capability lists and per-model files are exactly the drift this app exists to kill;
do not reintroduce them by editing a generated file in place.

## Reuse before abstraction

1. **Search before creating.** Before adding a helper, type or module, search the whole repository by
   operation and data shape, including the primitive APIs it uses rather than only its proposed name.
2. **Preserve ownership and contract.** Reuse or extend an existing primitive when it owns the same
   operation and satisfies the required semantics.
3. **Reduce after green.** After focused tests and typechecking pass, inspect the diff for
   same-contract helpers, value shapes and test setup already owned elsewhere before running
   `npm run verify`.

## Bundle wires — the source of truth for a device fact

Each product's settings bundle is the code the eufy app itself runs for that product. The SDK ships what
every bundle sends and reads in `src/model/capabilities/bundle-wires.generated.{json,bin}`. **Check it
before you state or encode a unit, range, step, option, write or param for a property**, and before you
call a reading wrong or hide it. Never edit those files by hand.

Print one product's part, from this repo's root:

```sh
node -e '
const { readFileSync } = require("node:fs"), { inflateRawSync } = require("node:zlib");
const [model, id] = process.argv.slice(1), base = "../eufy-sdk/src/model/capabilities/bundle-wires.generated.";
const [at, length] = JSON.parse(readFileSync(base + "json")).at[model];
const { wires, frames } = JSON.parse(inflateRawSync(readFileSync(base + "bin").subarray(at, at + length)));
for (const product of Object.values(wires[id] ?? {}))
  for (const byValue of Object.values(product.write ?? {}))
    for (const [value, frame] of Object.entries(byValue)) if (typeof frame === "number") byValue[value] = frames[frame];
console.log(JSON.stringify(id ? wires[id] : Object.keys(wires), null, 2));
' T8223 device_snooze_time
```

- **Look at every product a rule covers**, not only the one in the report. `at` lists them all.
- **`write`** is per topology, then per UI value (`*` is any value). The number the device gets is in the
  frame's `payload`, not the UI value: snooze option `1` sends `snooze_time: 3600`.
- **`read`** names the params the app reads (`order`), and the field and map where there is one. It can
  differ from the param the write uses.
- **The thing catalog (`@mega-yfue/eufy-sdk/catalog`) says which properties a product lists and their
  labels.** Where it and the bundle disagree on a value, the bundle wins: the catalog labels a T8420 snooze
  option "5min", and its bundle sends 900 seconds.
- **Absence proves little.** The bundles hold settings, so a plain reading such as the battery temperature
  is in none of them. That is no reason to hide it.
- A wrong or missing wire is fixed in the SDK, under its own `AGENTS.md`, never worked around here.

## Hard rules

- **Device truth lives in the SDK; this app is presentation.** The converse of the SDK's
  consumer-agnostic rule. Wire ids, parameter polarity, frame shapes, device classification and
  evidence gating are SDK concerns and never appear here — this repo decides which asset to show,
  which Homey capability fits, what a card says, when to poll. A wrong or missing device fact is
  fixed in `../eufy-sdk` (under its rules), then pulled in with `npm run sync:sdk` — never patched
  around here with a model check or a hard-coded id.
- **Map capabilities from `describe().details`, never from `device.properties`.** `details` is built
  from the live bound object with the SDK's evidence, provider and unverified-write gates already
  applied — it describes what THIS unit has. The flat schema describes what the product line can
  have. A control the SDK will not honour must never reach a user.
- **Standard Homey capability first.** A standard capability gets native UI, Insights, voice control
  and generated Flow cards for free; a generated custom one is the fallback, shaped by the property's
  own type and kind. Both come out of `lib/capability-map.ts` — the single source of truth for the
  mapping; do not map a eufy property to a Homey capability anywhere else.
- **The user-facing English lives in this repo — and only user-facing English.** SDK property
  descriptions are protocol documentation carrying wire ids and verification notes; they never reach
  a label, a card or a hint. The asymmetry in `lib/flow.ts` is deliberate: an event with no copy
  still gets a trigger card (a lost event cannot be re-fired), a method with no copy gets **no**
  action card (an auto-named button that commands real hardware is worse than none).
- **Locales stay in lockstep.** Every language the old apps shipped is carried forward, and every
  `locales/` bundle has exactly the keys English has — `test/locales.test.ts` enforces both. A new
  RUNTIME string means twelve files, not one. `tools/i18n.ts` holds the one list of those twelve;
  nothing else names them.

  There are **two** translated surfaces and they never meet. `locales/*.json` is the RUNTIME bundle
  `Homey.__()` reads. The MANIFEST — driver names, settings, capability titles, Flow cards, the store
  listing — is static JSON Homey renders itself, and is translated by carrying every language inside
  each `{ "en": … }` object. **In a compose file you edit by hand, write the twelve languages into
  the object.** That is Homey's own i18n, it is visible to anyone reading the file, and nothing
  generates it. Athom's own CLI fills a gap for you — in a hand-written file or a generated one, it
  adds only the languages an object is missing and never touches one it already has:

  ```
  homey app translate --file "$PWD/drivers/camera/driver.compose.json" \
    --languages nl,da,de,es,fr,it,no,sv,pl,ru,ko
  ```

  Name the languages: the default list adds `ar`, which this app does not ship. It calls OpenAI with
  your own `OPENAI_API_KEY`, one request per string, and Athom's own advice is to read every line
  before committing. Use `--file`: pointed at the repository as a whole it also rewrites `locales/`
  and `README.txt`, and adds `ar` to everything it touches.

  The generated files hold their translations the same way — in the file, beside the English. They
  just cannot be typed in, because `gen-capabilities` and `gen-flow` rebuild their 173 files from
  scratch every run. So `expand()` in `tools/i18n.ts` reads the committed manifest, keys every
  translation it finds by its English, and puts them back on the way out: what is in the manifest
  stays in the manifest, and there is no catalogue anywhere. A genuinely new string is written in
  English alone and named on the console — translate that generated file with the command above and
  commit it.

  **English is all Homey requires.** Its own manifest schema (`homey-lib`, `i18nObject`) is
  `required: ["en"]` with every other language optional, so an untranslated string is valid and
  renders in English. Translating is a quality bar this app sets, not a build rule — which is why a
  new string warns instead of failing. `test/manifest-locales.test.ts` is the bar: a string is
  translated into all twelve languages or into none — a tile that reads Dutch until its third row is
  worse than one that reads English throughout.

  A Flow card's title is a capability name dropped into a sentence, not a fixed string, so those are
  composed from `PATTERNS` in `tools/gen-flow.ts` — the English sentence written once rather than
  five hundred times. The composed title is what gets looked up, so "Set Night Vision" keeps
  whatever a language made of it, including one that puts the verb last, and goes on agreeing with
  "Night Vision" because both are filled in from the same place — which is what keeps them agreeing
  in a language
  whose verb goes last. Homey's `[[arg]]` and `!{{a|b}}` markup survives translation verbatim;
  `test/manifest-locales.test.ts` checks that, that every string in `app.json` carries all twelve
  languages, and that one English string has one translation everywhere it appears.
- **No real device data — anywhere** (code, tests, docs, commit messages, fixtures). Serials
  (`T####…`), the P2P device id (an encryption-key input — treat it as a credential), account and
  user ids, device names, LAN/WAN IPs, key material and capture files are PII or secrets. Redact to
  synthetic placeholders; when a spec needs a correctly _shaped_ value, synthesize it rather than
  pasting a real one. Grep your diff before committing. Never commit a `.env` or a session file.
- **Homey is a constrained host — write like memory is scarce, because it is.** Video fragments are
  Buffers, Buffers are **external** memory, and `process.memoryUsage()` **throws** on Homey — use
  `lib/memory.ts`, which reads V8 directly, and log memory on every media open/close. Live video is
  eufy's own RTSP (the app never holds the bytes), and what the app does publish gets an idle teardown
  (`lib/rtsp-video.ts`).

  **The budget, from Athom (2026-09-10), and it is smaller than this repo assumed.** An app is limited
  to **150 MB RSS** — a hard figure, not a warning with a ~160 MB stop behind it, which is what every
  table written before this date reasons against; read those ~10 MB optimistic. Node also runs with
  `--max-old-space-size=64`, so the JS heap is capped well below the RSS limit and RSS is dominated by
  what is NOT the heap: shared library pages (~50 MB, and they count), and external Buffers, which
  V8's GC has little pressure to collect while the heap sits at 28 of its 64.

  **Homey Pro (2016–2019) counts differently (Athom, 2026-12-16).** There the figure is **PSS + swapped
  memory**, not RSS, so shared library pages are charged pro rata and the same app reads far lower
  (~44 MB). The limit is also 150 MB, but it stops the app only after two consecutive one-a-minute
  readings above it (~2 minutes); above **300 MB** it stops at once. The heap is the nearer wall on
  that hardware: past 64 MB of old space Node itself dies out-of-memory, whatever the 150 MB says.

  Measured on a Homey Pro 2026: **119 MB cold idle**, so the whole discretionary budget is ~31 MB —
  and one watched live stream takes ~30 of it, permanently (the floor settles at 149 and does not
  return; see `investigations/malloc-arenas.md`, whose stated mechanism is refuted and whose
  replacement is a hypothesis). Treat idle RSS as the number to reduce: it is the only one that buys
  room for everything else.

  **An app CAN execute a binary shipped inside its own bundle on a Homey Pro.** `martijnpoppen/com.eufylife.security` does
  exactly that in production: `bin/ffmpeg-arm64` (59 MB), `bin/ffmpeg-arm32` (29 MB) and `bin/mediamtx`
  (43 MB), resolved relative to `__dirname`, checked with `fs.accessSync(X_OK)` and then run.

  **`/userdata` is executable too** — a binary copied there and `chmod +x`'d runs. The older note that a
  Homey Pro "refuses `execve` for a byte-perfect static build landed in `/userdata`" is measured false;
  whatever that observation was, it was not the volume.

  **Never `spawn(..., { stdio: "ignore" })`.** libuv opens `/dev/null` for each ignored descriptor, and
  this namespace has no `/dev/null` — confirmed by direct measurement, alongside no `/bin/sh`, no
  `PATH`, and a `process.execPath` naming a path not on disk. An `"ignore"` spawn therefore answers
  `ENOENT` for EVERY target, including files that demonstrably exist, which reads as "the platform
  refuses to execute" and is not that. Isolated on the same binary in one run:

  ```
  bundled binary   stdio "pipe", cwd /   ok
  bundled binary   stdio "inherit"       ok
  bundled binary   stdio "ignore"        ENOENT
  ```

  Default pipes are the working shape, which is what that app uses. A shell script still fails whatever
  the stdio, because its `#!/bin/sh` has no interpreter to resolve; and `process.execPath` is genuinely
  unusable, so a Node child is out. A binary — bundled or downloaded — is not.

  Homey Cloud still spawns nothing, ever, and this app targets `["local", "cloud"]`, so a Cloud install
  has **no Snapshot image at all** — stated to the user, never worked around, and the Event image needs
  no decoder. The on-demand snapshot decodes a keyframe in a CHILD: `lib/ffmpeg.ts` fetches a musl
  static build into `/userdata/bin` on first use and `lib/snapshot.ts` pipes one access unit through it,
  Annex-B in on stdin, JPEG out on stdout. A capture costs this process about a megabyte, because the
  platform does not charge an app for its children.

  **An app may also listen on a loopback port** — measured on a Homey Pro, where `lib/live-egress.ts`
  binds one and serves the P2P stream to Homey's own player. That is the live-video fallback for a
  camera whose station refuses RTSP (a HomeBase 3 on older firmware refuses TCP 554). Whether the frontend
  actually pulls a `createVideoOther` loopback URL is the one media question still open on hardware.

  Three platform facts are load-bearing there, and each cost a wrong conclusion before it was found:
  the build must be **musl** (a glibc one dies on `std::random_device`, for want of `/dev/urandom`);
  **never `stdio: "ignore"`** (no `/dev/null`, so libuv fails the spawn with `ENOENT` against the
  command); and set `cwd` explicitly (libuv answers `ENOENT` for one that does not resolve).

  There were in-process decoders — a WASM H.265 decoder in a worker and Broadway for H.264 Baseline —
  and they are gone. They cost ~50 MB a capture, which did not fit under a Homey Pro's 150 MB cap, and
  between them covered less than `ffmpeg` does alone: H.264 High with CABAC is on this fleet and neither
  could touch it. `docs/investigations/in-process-decoders.md` has the measurements; do not reintroduce
  one without reading why it left.

- **Gate nothing by platform; isolate what differs.** Homey's video API is documented on Pro **and**
  Cloud. What differs is how the media endpoint is addressed, and `lib/platform.ts` is the only
  module allowed to know. A platform limit must be a **documented** limit before code branches on
  it — an inference about the platform has been wrong here before.
- **Comments: JSDoc above the declaration, ground-truth, no inline body comments.** Put the rationale
  in a JSDoc block **above** the function, type or field; do not narrate inside the body with `//`
  lines. State what is verified, not the iteration history of how you got there. Where behaviour was
  established empirically (a Homey quirk, a player's tolerance), the JSDoc says what was measured.
- **No backward-compat below 1.0.** Remove speculative and dead code rather than keeping old shapes
  beside new ones. The only paired devices are the maintainers' own, so re-pairing is an acceptable
  cost and code is not preserved out of caution.
- **A shipped capability id is never deleted.** Homey validates a device's WHOLE capability array on
  every add and every remove, so an id the app no longer defines fails all of them — including the
  `removeCapability` that would clear it, which strands every paired device carrying one. A
  definition outlives its property: while the property exists the withheld pass keeps it, and once
  the SDK stops declaring the property it moves verbatim into `RETIRED` in
  `tools/gen-capabilities.ts`. An id leaves that table when no install can still carry it — a release
  decision, never a consequence of the SDK moving.

## Recording what you learn

`docs/plan/` is the design record; `docs/investigations/` is where an experiment's **verdict** goes —
what was tried, what the numbers showed, and where the work lands (this repo, the SDK, or Athom).
When a change rests on a measurement or a platform quirk, write it down there or in the relevant
JSDoc; a conclusion that lives only in a chat log will be re-derived wrongly.
