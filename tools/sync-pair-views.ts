/**
 * Mirror the shared pair views into the repair tree.
 *
 * Homey Compose resolves `$template` against `.homeycompose/drivers/pair/` for a pair view and
 * `.homeycompose/drivers/repair/` for a repair one — two separate lookups, with no way to point the
 * second at the first. Our country and captcha views are the same views in both flows, so without
 * this they would be two hand-kept copies that drift.
 *
 * `.homeycompose/drivers/pair/<id>/index.html` is the source of truth. The repair copies are
 * generated and should not be edited.
 *
 * It also clears up after a REMOVED driver. Compose materialises its own copy of every view into
 * `drivers/<id>/pair|repair/`, and those copies are gitignored — so deleting a driver removes its
 * tracked files and leaves the folder standing in every existing checkout, holding nothing but
 * generated HTML. Compose then finds a driver directory with no `driver.compose.json` and stops with
 * `ENOENT ... /drivers/<id>/driver.compose.json`, which names the file rather than the reason. Git
 * cannot clean it (the contents are ignored) and neither can a pull.
 *
 *   node tools/sync-pair-views.mjs           write the copies, and remove a removed driver's leftovers
 *   node tools/sync-pair-views.mjs --check   fail if either is out of date (CI)
 */

import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PAIR = join(ROOT, '.homeycompose', 'drivers', 'pair');
const REPAIR = join(ROOT, '.homeycompose', 'drivers', 'repair');
const BANNER = '<!-- GENERATED from .homeycompose/drivers/pair/%s/ — edit that, then run npm run sync:views -->\n';
const check = process.argv.includes('--check');
const DRIVERS = join(ROOT, 'drivers');

/**
 * Driver folders Compose would choke on: present on disk, with no `driver.compose.json` in them.
 *
 * A driver being written by hand and not yet composed would look the same, which is why this only
 * ever reports folders that hold NOTHING but the generated view trees. A half-built driver has
 * something else in it.
 */
function orphanedDrivers(): string[] {
  if (!existsSync(DRIVERS)) return [];
  return readdirSync(DRIVERS, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .filter((entry) => !existsSync(join(DRIVERS, entry.name, 'driver.compose.json')))
    .filter((entry) =>
      readdirSync(join(DRIVERS, entry.name)).every((child) => child === 'pair' || child === 'repair'),
    )
    .map((entry) => entry.name);
}

/**
 * Views that belong to pairing alone and must NOT be mirrored into repair.
 *
 * `welcome` greets someone arriving from one of the old eufy apps. Repair is re-authentication for a
 * device that is already paired here, so whoever is in it migrated long ago — the greeting has no
 * meaning there, and the repair flow does not reference it. Mirroring it anyway would put nine copies
 * of dead HTML in the bundle.
 */
const PAIR_ONLY = new Set(['welcome']);

const views = existsSync(PAIR)
  ? readdirSync(PAIR, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .filter((id) => !PAIR_ONLY.has(id))
  : [];

const expected = new Map<string, string>(
  views.map((id) => [id, BANNER.replace('%s', id) + readFileSync(join(PAIR, id, 'index.html'), 'utf8')]),
);

if (check) {
  const problems: string[] = [];
  const onDisk = existsSync(REPAIR)
    ? readdirSync(REPAIR, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name)
    : [];

  for (const id of onDisk) if (!expected.has(id)) problems.push(`stale: repair/${id}`);
  for (const id of orphanedDrivers()) problems.push(`removed driver left behind: drivers/${id}`);
  for (const [id, html] of expected) {
    const file = join(REPAIR, id, 'index.html');
    if (!existsSync(file)) problems.push(`missing: repair/${id}`);
    else if (readFileSync(file, 'utf8') !== html) problems.push(`changed: repair/${id}`);
  }

  if (problems.length) {
    console.error('Repair views are out of date. Run `npm run sync:views`.\n');
    for (const p of problems) console.error(`  ${p}`);
    process.exit(1);
  }
  console.log(`repair views up to date (${expected.size})`);
  process.exit(0);
}

for (const id of orphanedDrivers()) {
  rmSync(join(DRIVERS, id), { recursive: true, force: true });
  console.log(`removed drivers/${id} — a removed driver's generated views, which git cannot clean`);
}

rmSync(REPAIR, { recursive: true, force: true });
for (const [id, html] of expected) {
  mkdirSync(join(REPAIR, id), { recursive: true });
  const { writeFileSync } = await import('node:fs');
  writeFileSync(join(REPAIR, id, 'index.html'), html);
  const assets = join(PAIR, id, 'assets');
  if (existsSync(assets)) cpSync(assets, join(REPAIR, id, 'assets'), { recursive: true });
}
console.log(`synced ${expected.size} repair views`);
