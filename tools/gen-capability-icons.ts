/**
 * Vendor the capability glyphs out of Bootstrap Icons, and copy in the few it does not draw.
 *
 * Homey resolves a capability's `icon` from a file inside the app bundle, so the glyphs
 * `lib/capability-icon.ts` names have to be on disk — `homey app validate` fails the build on one
 * that is not. They are copied rather than imported at runtime because an app bundle ships what it
 * ships: nothing resolves `node_modules` on a Homey.
 *
 *   npx tsx tools/gen-capability-icons.ts           write the files
 *   npx tsx tools/gen-capability-icons.ts --check   fail if the files are out of date (CI)
 *
 * `bootstrap-icons` is a devDependency, so the version this vendored from is pinned in the lockfile
 * and upgrading the set is one `npm update` and one run of this. The SVGs are copied VERBATIM: an
 * unmodified MIT file is auditable against its upstream, and the art already paints with
 * `fill="currentColor"`, which is exactly what this app's own driver glyphs do.
 *
 * TWO sources, in that order. Bootstrap Icons is a set of interface symbols and genuinely has no
 * animal in it, which is how "Pet detected" and "Dog detected" came to be drawn as a heart. So a name
 * it does not cover falls through to `assets/capability-glyphs/`, this app's own, drawn on the same
 * 16 grid with the same `currentColor`. Bootstrap FIRST, always: the app-owned directory is for what
 * the set cannot draw, not a second place to pick a glyph, and that order makes adding a competing
 * copy of an existing symbol a no-op rather than an override.
 *
 * The directory is rebuilt rather than added to, so a glyph that stops being named stops shipping.
 */

import { mkdirSync, copyFileSync, existsSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ICON_NAMES } from '../lib/capability-icon.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = join(ROOT, 'node_modules', 'bootstrap-icons');
/** This app's own glyphs, for the names Bootstrap Icons does not draw. See the module doc. */
const OWN = join(ROOT, 'assets', 'capability-glyphs');
const OUT = join(ROOT, 'assets', 'capabilities');
const check = process.argv.includes('--check');

/** The licence ships beside the art: Bootstrap Icons is MIT, this app is PolyForm Strict 1.0.0. */
const LICENCE = 'LICENSE';

/** Where a named glyph comes from: the vendored set, or this app's own where that has none. */
function sourceOf(name: string): string | undefined {
  for (const candidate of [join(SOURCE, 'icons', `${name}.svg`), join(OWN, `${name}.svg`)]) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

/** Every file this directory should contain, mapped to where it is copied from. */
const wanted = new Map<string, string>([[LICENCE, join(SOURCE, 'LICENSE')]]);

for (const name of ICON_NAMES) {
  const from = sourceOf(name);
  if (!from) {
    console.error(
      `${name}.svg: neither bootstrap-icons nor ${OWN} has it. Is bootstrap-icons installed, ` +
        'and does the glyph exist under that name in one of the two?',
    );
    process.exit(1);
  }
  wanted.set(`${name}.svg`, from);
}

if (!existsSync(join(SOURCE, 'LICENSE'))) {
  console.error(`${LICENCE}: bootstrap-icons is not installed. Run \`npm install\`.`);
  process.exit(1);
}

if (check) {
  const onDisk = existsSync(OUT) ? readdirSync(OUT) : [];
  const problems: string[] = [];

  for (const file of onDisk) if (!wanted.has(file)) problems.push(`stale: ${file}`);
  for (const [file, from] of wanted) {
    const to = join(OUT, file);
    if (!existsSync(to)) {
      problems.push(`missing: ${file}`);
      continue;
    }
    if (readFileSync(to).equals(readFileSync(from))) continue;
    problems.push(`changed: ${file}`);
  }

  if (problems.length) {
    console.error('Vendored capability icons are out of date. Run `npm run gen:icons`.\n');
    for (const p of problems) console.error(`  ${p}`);
    process.exit(1);
  }
  console.log(`capability icons up to date (${ICON_NAMES.length})`);
  process.exit(0);
}

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
for (const [file, from] of wanted) copyFileSync(from, join(OUT, file));

console.log(`vendored ${ICON_NAMES.length} capability icons`);
