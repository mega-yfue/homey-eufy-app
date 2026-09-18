/**
 * Fill in every language on the hand-written manifest sources.
 *
 * The generated compose files translate themselves — `gen-capabilities` and `gen-flow` run their own
 * output through `expand` before writing it. The rest of the manifest is authored by hand, and this
 * is the pass that keeps it in step: the English in each file stays the source of truth, the other
 * eleven languages are filled in from `tools/translations/`, and nothing else about the file moves.
 *
 * Authoring therefore stays one line of English. Adding the translation is a separate, reviewable
 * edit to one catalogue per language, and `--check` is what stops the two drifting.
 *
 *   npx tsx tools/gen-i18n.ts           write the translations in
 *   npx tsx tools/gen-i18n.ts --check   fail if a file is out of date (CI)
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TILES } from '../lib/routing.js';
import { assertTranslated, expand } from './i18n.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const check = process.argv.includes('--check');

/**
 * The App Store changelog is translated where a translation exists and left in English where one
 * does not.
 *
 * Every other file here is held to a complete translation. The changelog cannot be: Athom's own
 * version action writes the release note, in English, straight into `.homeychangelog.json` as part
 * of the release commit — so failing on an untranslated entry would fail CI on every release.
 */
const OPTIONAL = new Set(['.homeychangelog.json']);

const files = [
  '.homeycompose/app.json',
  '.homeycompose/drivers/templates/eufy.json',
  '.homeychangelog.json',
  ...TILES.map((tile) => `drivers/${tile}/driver.compose.json`),
  'widgets/guard/widget.compose.json',
  'widgets/vacuum/widget.compose.json',
];

const expected = new Map<string, string>();
for (const file of files) {
  const source = readFileSync(join(ROOT, file), 'utf8');
  const translated = expand(JSON.parse(source) as unknown, OPTIONAL.has(file));
  expected.set(file, `${JSON.stringify(translated, null, 2)}\n`);
}
assertTranslated();

if (check) {
  const stale = files.filter((file) => readFileSync(join(ROOT, file), 'utf8') !== expected.get(file));
  if (stale.length) {
    console.error('Manifest translations are out of date. Run `npm run gen:i18n`.\n');
    for (const file of stale) console.error(`  changed: ${file}`);
    process.exit(1);
  }
  console.log(`manifest translations up to date (${files.length} files)`);
  process.exit(0);
}

let written = 0;
for (const [file, json] of expected) {
  if (readFileSync(join(ROOT, file), 'utf8') === json) continue;
  writeFileSync(join(ROOT, file), json);
  written += 1;
}
console.log(`translated ${written} of ${files.length} manifest files`);
