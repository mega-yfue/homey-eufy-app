/**
 * Generate `.homeycompose/capabilities/*.json` from the SDK's own capability tables.
 *
 * Homey capability definitions are static files, so a property with no standard Homey equivalent
 * needs one on disk. Hand-maintaining ~90 of them across nine device families is exactly the
 * per-model drift this app exists to avoid, so they are generated from `CAPABILITY_MODULES` — the
 * same declaration the SDK derives its own getters and setters from.
 *
 *   node tools/gen-capabilities.mjs           write the files
 *   node tools/gen-capabilities.mjs --check   fail if the files are out of date (CI)
 *
 * Titles are derived from the property NAME, never from the SDK's `description`: those descriptions
 * are protocol documentation and carry wire ids, model codes and verification notes that must not
 * reach a user-facing label.
 */

import { mkdirSync, readFileSync, readdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CAPABILITY_MODULES } from '@mega-yfue/eufy-sdk';
import type { PropertySpec } from '@mega-yfue/eufy-sdk';

/** A Homey custom-capability definition, as it is written to `.homeycompose/capabilities/<id>.json`. */
interface CapabilityDefinition {
  type: 'boolean' | 'number' | 'string' | 'enum';
  title: { en: string };
  getable: boolean;
  setable: boolean;
  uiComponent: string | null;
  insights: boolean;
  units?: { en: string };
  min?: number;
  max?: number;
  step?: number;
  values?: { id: string; title: { en: string } }[];
}
import { DETECTION_CAPABILITIES } from '../lib/detection.js';
import {
  STANDARD,
  customIdFor,
  narrowsWrite,
  shapeOf,
  writeOnlyMembers,
  type Read,
} from '../lib/capability-map.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, '.homeycompose', 'capabilities');
const check = process.argv.includes('--check');

/**
 * Titles the property's own name does not give.
 *
 * Keyed by the generated capability id, and used sparingly: the derived name is right for almost
 * everything, and the SDK's `description` must never become a title — those are protocol
 * documentation carrying wire ids and model codes. These are the cases where the derived name is
 * ambiguous ON THE TILE it appears: a camera's spotlight controls sit next to the camera's own on/off
 * and brightness means nothing without saying whose.
 */
const TITLES: Readonly<Record<string, string>> = {
  eufy_light_light: 'Spotlight',
  eufy_light_brightness: 'Spotlight brightness',
};

/** `nightVision` → `Night Vision`; `rssi` → `RSSI`. */
function titleOf(name: string): string {
  const initialisms: Record<string, string> = { rssi: 'RSSI', ai: 'AI', led: 'LED', sd: 'SD', wdr: 'WDR', iq: 'IQ', pir: 'PIR' };
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[\s_]+/)
    .map((w) => initialisms[w.toLowerCase()] ?? w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

/** Homey `units` wants a translation object; the SDK gives a bare string. */
function unitsOf(spec: PropertySpec): { en: string } | undefined {
  return spec.unit ? { en: spec.unit } : undefined;
}

/**
 * A percent-kind number is 0–100 with a known domain; everything else is left unbounded, because
 * inventing a range the device does not honour makes the slider lie.
 */
function rangeOf(spec: PropertySpec): { min?: number; max?: number; step?: number } {
  if (spec.kind === 'percent') return { min: 0, max: 100, step: 1 };
  return {};
}

/**
 * The member a property is published from — `property` when it names one, else the member's own key.
 *
 * Needed because a `PropertySpec` states the READ domain only, and whether the setter accepts less
 * than that is declared on the member, in the argument the SDK publishes for it.
 */
function memberFor(capability: string, property: string): { args?: readonly ActionArg[] } | undefined {
  const members = (CAPABILITY_MODULES as Readonly<Record<string, { members?: Record<string, Member> }>>)[capability]
    ?.members;
  const found = Object.entries(members ?? {}).find(([name, m]) => (m?.property ?? name) === property);
  return found?.[1];
}

interface ActionArg {
  values?: readonly (string | number)[];
}
interface Member {
  property?: string;
  args?: readonly ActionArg[];
}

/**
 * Whether this property's setter accepts fewer values than the read reports.
 *
 * See `narrowsWrite` — the capability is then generated read-only, because a Homey enum has one
 * domain for both directions and the read's has to win.
 */
function narrowed(capability: string, spec: PropertySpec): boolean {
  const readValues = Object.keys(spec.enumValues ?? {}).map(Number);
  return narrowsWrite(readValues, memberFor(capability, spec.name)?.args?.[0]?.values);
}

function definitionFor(capability: string, spec: PropertySpec): CapabilityDefinition | null {
  const writable = Boolean(spec.writable) && !narrowed(capability, spec);
  const shape = shapeOf({ type: spec.type, writable } as Read);
  if (!shape) return null;

  const def: CapabilityDefinition = {
    type: shape.type,
    title: { en: titleOf(spec.name) },
    getable: true,
    setable: writable,
    uiComponent: shape.uiComponent,
    insights: shape.insights && shape.type !== 'string',
  };

  const units = unitsOf(spec);
  if (units) def.units = units;
  if (shape.type === 'number') Object.assign(def, rangeOf(spec));
  if (shape.type === 'enum') {
    def.values = Object.entries(spec.enumValues ?? {}).map(([value, label]) => ({
      id: String(value),
      title: { en: String(label) },
    }));
    // An enum with no declared domain cannot be rendered as a picker.
    if (!def.values.length) return null;
  }
  return def;
}

/** Apply a {@link TITLES} override, if this id has one. */
function titled(id: string, def: CapabilityDefinition): CapabilityDefinition {
  const override = TITLES[id];
  return override ? { ...def, title: { en: override } } : def;
}

const generated = new Map<string, CapabilityDefinition>();
const skipped: string[] = [];

for (const [capability, module] of Object.entries(CAPABILITY_MODULES)) {
  for (const spec of module.properties ?? []) {
    // Rule 1 covers it — unless the property's domain is wider than the Homey capability,
    // in which case both are installed (see StandardEntry.alsoCustom).
    const standard = STANDARD[`${capability}.${spec.name}`];
    if (standard && !standard.alsoCustom) continue;
    // NOT skipped for being withheld — see the note above the WITHHELD pass at the end of this file.
    const id = customIdFor(capability, spec.name);
    if (generated.has(id)) continue;
    const def = definitionFor(capability, spec);
    if (!def) {
      skipped.push(`${capability}.${spec.name} (${spec.type})`);
      continue;
    }
    generated.set(id, titled(id, def));
  }

  // Write-only members are absent from `properties` — no getter means no PropertySpec — so they need
  // their own pass, or the capability their setter binds to would have no file on disk.
  for (const wo of writeOnlyMembers(capability)) {
    const id = customIdFor(wo.capability, wo.member);
    if (generated.has(id)) continue;
    const def = definitionFor(capability, wo.spec);
    if (!def) {
      skipped.push(`${capability}.${wo.member} (${wo.spec.type}, write-only)`);
      continue;
    }
    // Never charted: Insights plots a value over time, and this one is only ever what Homey last
    // wrote. The chart would be a flat line at the last write, which says nothing about the device.
    generated.set(id, { ...titled(id, def), insights: false });
  }
}

/*
 * A withheld capability keeps its DEFINITION, and only stops being assigned.
 *
 * Deleting the file looked right and broke every paired device. Homey validates a device's whole
 * capability array on every `addCapability`/`removeCapability`, so one id the app no longer defines
 * fails all of them — including the `removeCapability` that would clear it. A device that already
 * carried `eufy_motion_aidetecttype` could therefore neither shed it nor gain anything new: every
 * call answered `Invalid Capability` with a 404, for as long as the definition was missing.
 *
 * So the definitions stay and `capabilitiesFor` does the withholding (lib/capability-map.ts). No
 * device is given one, an installed device sheds the one it has, and nothing appears on a tile.
 *
 * They can be deleted for real once no install still carries one — a release or two, not this one.
 * Until then a definition with nothing assigned to it costs a few hundred bytes of app.json.
 */

// Detection alarms. These come from push EVENTS rather than from any property, so no pass over
// `CAPABILITY_MODULES` can find them — Homey still needs a capability file for each, and only
// `alarm_motion` exists as a standard one. Read-only booleans: the device reports a detection, and
// nothing a user presses could make one true. See lib/detection.ts.
for (const [id, title] of Object.entries(DETECTION_CAPABILITIES)) {
  generated.set(id, {
    type: 'boolean',
    title: { en: title },
    getable: true,
    setable: false,
    uiComponent: 'sensor',
    insights: true,
  });
}

const serialise = (def: CapabilityDefinition): string => `${JSON.stringify(def, null, 2)}\n`;

if (check) {
  const onDisk = existsSync(OUT) ? readdirSync(OUT).filter((f) => f.endsWith('.json')) : [];
  const expected = [...generated.keys()].map((id) => `${id}.json`).sort();
  const problems: string[] = [];

  for (const f of onDisk) if (!expected.includes(f)) problems.push(`stale: ${f}`);
  for (const id of generated.keys()) {
    const file = join(OUT, `${id}.json`);
    if (!existsSync(file)) {
      problems.push(`missing: ${id}.json`);
      continue;
    }
    if (readFileSync(file, 'utf8') !== serialise(generated.get(id)!)) problems.push(`changed: ${id}.json`);
  }

  if (problems.length) {
    console.error('Generated capabilities are out of date. Run `npm run gen:capabilities`.\n');
    for (const p of problems) console.error(`  ${p}`);
    process.exit(1);
  }
  console.log(`capabilities up to date (${generated.size})`);
  process.exit(0);
}

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
for (const [id, def] of generated) writeFileSync(join(OUT, `${id}.json`), serialise(def));

console.log(`generated ${generated.size} capabilities`);
if (skipped.length) console.log(`skipped ${skipped.length} unrenderable:\n  ${skipped.join('\n  ')}`);
