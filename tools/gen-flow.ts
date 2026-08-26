/**
 * Generate each driver's Flow trigger cards from the SDK's own capability modules.
 *
 * Homey declares Flow cards statically, so a card must exist at build time for an event a device may
 * or may not turn out to fire. The event names come from `CAPABILITY_MODULES`, scoped to each tile by
 * `TILE_CAPABILITIES`; only the English comes from this repo.
 *
 *   npx tsx tools/gen-flow.ts           write drivers/<id>/driver.flow.compose.json
 *   npx tsx tools/gen-flow.ts --check   fail if they are stale (CI)
 */

import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CAPABILITY_MODULES } from '@mega-yfue/eufy-sdk';
import type { Capability } from '@mega-yfue/eufy-sdk';
import { TILE_CAPABILITIES, TILES, type Tile } from '../lib/routing.js';
import { anyDetectionIdFor, isDetection, titleFor, triggerIdFor } from '../lib/flow.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const check = process.argv.includes('--check');

interface TriggerCard {
  id: string;
  title: { en: string };
  hint?: { en: string };
  tokens?: { name: string; type: string; title: { en: string }; example?: { en: string } }[];
}

/** Every event a capability emits, from the module's own inbound mappings. */
function eventsOf(capability: Capability): string[] {
  const module = CAPABILITY_MODULES[capability];
  const emitted = (module?.events ?? []).map((e) => e.emit).filter((e): e is string => Boolean(e));
  return [...new Set(emitted)];
}

/** The events a tile's devices could fire, deduplicated and ordered for a stable diff. */
function eventsForTile(tile: Tile): string[] {
  const events = new Set<string>();
  for (const capability of TILE_CAPABILITIES[tile]) for (const e of eventsOf(capability)) events.add(e);
  return [...events].sort();
}

function cardsForTile(tile: Tile): TriggerCard[] {
  const events = eventsForTile(tile);
  const cards: TriggerCard[] = events.map((event) => ({
    id: triggerIdFor(tile, event),
    title: { en: titleFor(event) },
  }));

  // One card that fires for every detection, with the kind as a token — so a detection class the SDK
  // adds later works in existing Flows, and "something happened" needs one card instead of twelve.
  if (events.some(isDetection)) {
    cards.push({
      id: anyDetectionIdFor(tile),
      title: { en: 'Anything was detected' },
      hint: { en: 'Fires for every detection this device reports. The token says which kind.' },
      tokens: [
        { name: 'type', type: 'string', title: { en: 'Detection' }, example: { en: 'personDetected' } },
      ],
    });
  }
  return cards;
}

const expected = new Map<string, string>();
for (const tile of TILES) {
  const cards = cardsForTile(tile);
  if (!cards.length) continue;
  expected.set(tile, `${JSON.stringify({ triggers: cards }, null, 2)}\n`);
}

const fileFor = (tile: string) => join(ROOT, 'drivers', tile, 'driver.flow.compose.json');

if (check) {
  const problems: string[] = [];
  for (const tile of TILES) {
    const file = fileFor(tile);
    const want = expected.get(tile);
    if (!want) {
      if (existsSync(file)) problems.push(`stale: ${tile}`);
      continue;
    }
    if (!existsSync(file)) problems.push(`missing: ${tile}`);
    else if (readFileSync(file, 'utf8') !== want) problems.push(`changed: ${tile}`);
  }
  if (problems.length) {
    console.error('Flow cards are out of date. Run `npm run gen:flow`.\n');
    for (const p of problems) console.error(`  ${p}`);
    process.exit(1);
  }
  console.log(`flow cards up to date (${expected.size} drivers)`);
  process.exit(0);
}

for (const tile of TILES) {
  const want = expected.get(tile);
  if (want) writeFileSync(fileFor(tile), want);
  else rmSync(fileFor(tile), { force: true });
}
console.log(`generated flow cards for ${expected.size} drivers`);
for (const [tile, json] of expected) {
  console.log(`  ${tile.padEnd(9)} ${(JSON.parse(json).triggers as TriggerCard[]).length} triggers`);
}
