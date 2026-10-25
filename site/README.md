# site/

The user-facing help site for the Homey app (VitePress). This repo is private, so the public
[`mega-yfue/homey-eufy-docs`](https://github.com/mega-yfue/homey-eufy-docs) repo builds it from here and
publishes it at <https://mega-yfue.github.io/homey-eufy-docs/>, nightly and on demand.
`.github/workflows/site.yml` only checks that it builds. It answers the questions users ask; the design record stays in `docs/`.

```bash
cd site && npm ci
npm run dev       # live preview
npm run build     # what CI runs; fails on a dead link
```

`migration.md` includes `../docs/migration.md`, so the migration guide has one copy.

`supported-devices.md` is not in git: `scripts/sync-devices.mjs` copies it, with its photos and icons,
from the eufy SDK's device gallery before every `dev` and `build`. It looks for the SDK at
`EUFY_SDK_DIR`, or at `../eufy-sdk` beside this repo — the checkout the app is built against. The app bundle
never ships this folder (`.homeyignore`).
