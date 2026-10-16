# site/

The user-facing help site for the Homey app (VitePress), published to GitHub Pages by
`.github/workflows/site.yml`. It answers the questions users ask; the design record stays in `docs/`.

```bash
cd site && npm ci
npm run dev       # live preview
npm run build     # what CI runs; fails on a dead link
```

`migration.md` includes `../docs/migration.md`, so the migration guide has one copy. The app bundle
never ships this folder (`.homeyignore`).
