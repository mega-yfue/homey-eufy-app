/**
 * Copy the per-model artwork into the drivers that can pair each model.
 *
 * Homey resolves a pairing entry's `icon` relative to `/drivers/<driver_id>/assets/`, and the app
 * bundle is read-only, so a drawing a driver hands out has to be inside that driver's own folder.
 * `assets/icons/` stays the one source; this places each file in `drivers/<tile>/assets/models/` for
 * every tile `modelIconTiles` names, and `lib/model-icon.ts` answers the path a pairing entry carries.
 *
 *   npx tsx tools/gen-model-icons.ts           write the files
 *   npx tsx tools/gen-model-icons.ts --check   fail if the files are out of date (CI)
 *
 * Each `models/` directory is rebuilt rather than added to, so a drawing that stops reaching a tile
 * stops shipping in it.
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MODELS_DIR, modelIconTiles } from '../lib/model-icon.js';
import { TILES } from '../lib/routing.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = join(ROOT, 'assets', 'icons');
const check = process.argv.includes('--check');

/** Tile → file name → the source it is copied from. */
const wanted = new Map<string, Map<string, string>>(TILES.map((tile) => [tile, new Map()]));
for (const file of readdirSync(SOURCE)) {
  if (!file.endsWith('.svg')) continue;
  for (const tile of modelIconTiles(file.slice(0, -4).toUpperCase())) wanted.get(tile)!.set(file, join(SOURCE, file));
}

const outOf = (tile: string) => join(ROOT, 'drivers', tile, 'assets', MODELS_DIR);
const total = [...wanted.values()].reduce((n, files) => n + files.size, 0);

if (check) {
  const problems: string[] = [];
  for (const [tile, files] of wanted) {
    const out = outOf(tile);
    const onDisk = existsSync(out) ? readdirSync(out) : [];
    for (const file of onDisk) if (!files.has(file)) problems.push(`stale: ${tile}/${file}`);
    for (const [file, from] of files) {
      const to = join(out, file);
      if (!existsSync(to)) problems.push(`missing: ${tile}/${file}`);
      else if (!readFileSync(to).equals(readFileSync(from))) problems.push(`changed: ${tile}/${file}`);
    }
  }
  if (problems.length) {
    console.error('Driver model icons are out of date. Run `npm run gen:model-icons`.\n');
    for (const p of problems) console.error(`  ${p}`);
    process.exit(1);
  }
  console.log(`driver model icons up to date (${total} across ${TILES.length} drivers)`);
  process.exit(0);
}

for (const [tile, files] of wanted) {
  const out = outOf(tile);
  rmSync(out, { recursive: true, force: true });
  if (files.size === 0) continue;
  mkdirSync(out, { recursive: true });
  for (const [file, from] of files) copyFileSync(from, join(out, file));
}

console.log(`copied ${total} model icons across ${TILES.length} drivers`);
