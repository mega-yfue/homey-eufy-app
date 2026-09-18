/**
 * Refresh the offline snapshot of eufy's region list.
 *
 * `lib/region-fallback.ts` exists so the country dropdown is never empty when the live file cannot be
 * reached. It is a capture, not a maintained list — run this to re-take it.
 *
 *   npm run sync:regions                               fetch the live file and rewrite the snapshot
 *   npx tsx tools/sync-regions.ts path/to/region.json  rewrite it from a local copy
 *
 * Deliberately NOT wired into `verify` or CI: the snapshot going stale is not a failure, and CI
 * cannot always reach the vendor. Refresh it when you notice eufy's list has moved.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { REGION_URL, parseRegions } from '../lib/region.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const localPath = process.argv[2];

const payload = localPath
  ? JSON.parse(readFileSync(localPath, 'utf8'))
  : ((await (await fetch(REGION_URL)).json()) as unknown);

const regions = parseRegions(payload);
if (!regions.length) {
  console.error(`No usable entries found in ${localPath ?? REGION_URL} — refusing to write an empty snapshot.`);
  process.exit(1);
}

const body = regions.map((c) => `  { id: '${c.id}', label: ${JSON.stringify(c.label)} },`).join('\n');
writeFileSync(
  join(ROOT, 'lib', 'region-fallback.ts'),
  `import type { CountryOption } from './region.js';

/**
 * Offline snapshot of eufy's published region list.
 *
 * A verbatim capture of \`${REGION_URL}\` (${regions.length} entries), normalised to
 * \`{ id, label }\` by \`parseRegions\`. The live file is the authority — this exists only so the country
 * dropdown is never empty when it cannot be reached, because an empty dropdown leaves the user with no
 * way to finish pairing at all.
 *
 * Reproduced as the vendor states it, oddities included: eufy lists Palestine under \`BL\` (which is
 * really Saint Barthélemy) and swaps the two Virgin Islands' phone codes. Those are the values its own
 * cloud accepts, so correcting them here would be the bug.
 *
 * Regenerate with \`npm run sync:regions\` — do not hand-edit.
 */
export const FALLBACK_REGIONS: readonly CountryOption[] = [
${body}
];
`,
);
console.log(`snapshot rewritten from ${localPath ?? REGION_URL}: ${regions.length} entries`);
