import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { CAPABILITY_MODULES } from '@mega-yfue/eufy-sdk';
import {
  PTZ_CAPABILITY, SNAPSHOT_CAPABILITY, STANDALONE_CAPABILITY, STANDARD, TILE_HIDDEN, VACUUM_MARKERS, capabilitiesFor, customIdFor, writeOnlyMembers,
  type Detail,
} from '../lib/capability-map.js';

/** A capability module as the sweep below reads it — the SDK exports no type for the raw table. */
interface Module {
  members?: Record<
    string,
    {
      type?: string;
      kind?: string;
      unit?: string;
      writeOnly?: true;
      unexposed?: true;
      write?: unknown;
      writtenElsewhere?: boolean;
      property?: string;
      decodedKind?: string;
      decodedValues?: readonly (string | number)[];
      enumValues?: Record<number, string>;
    }
  >;
  events?: readonly { emit: string }[];
  emits?: readonly string[];
}

/** The generated ids of the toggles kept off the tile — button becomes `null` for these. */
const hiddenIds = new Set(
  [...TILE_HIDDEN].map((key) => {
    const [capability, property] = key.split('.');
    return customIdFor(capability, property);
  }),
);

const DIR = '.homeycompose/capabilities';
const files = readdirSync(DIR).filter((f) => f.endsWith('.json'));
const defs = Object.fromEntries(files.map((f) => [f.replace('.json', ''), JSON.parse(readFileSync(`${DIR}/${f}`, 'utf8'))]));

test('generated capabilities exist', () => {
  assert.ok(files.length > 0);
});

test('a retired id keeps its definition, so a device carrying one can shed it', () => {
  // Homey validates a device's WHOLE capability array on every add and every remove, so an id the app
  // no longer defines fails all of them — including the removeCapability that would clear it. The
  // withheld pass keeps a definition alive while its property exists; RETIRED keeps one alive after
  // the SDK drops the property, which is the same trap by a different route. These five were shipped
  // and are no longer declared anywhere, so nothing but that table can produce them.
  for (const id of [
    'eufy_person_detection_persondetected',
    'eufy_person_detection_persondetection',
    'eufy_storage_sdcard',
    'eufy_storage_storagefree',
    'eufy_storage_storagetotal',
  ]) {
    assert.ok(defs[id], `${id} was shipped and must keep its definition — see RETIRED in tools/gen-capabilities.ts`);
  }
});

test('no generated capability duplicates a standard mapping', () => {
  const standardIds = new Set(Object.values(STANDARD).map((s) => s.id));
  for (const id of Object.keys(defs)) {
    assert.ok(!standardIds.has(id), `${id} is both generated and standard-mapped`);
  }
});

test('no wire detail reaches a user-facing label', () => {
  // The SDK's property descriptions are protocol documentation — parameter ids, model codes,
  // verification notes. None of it belongs in a title a person reads.
  const forbidden = /verified|param|paramType|T8\d{3}|SET_PAYLOAD|CMD_|0x[0-9a-f]+|\bch\d\b/i;
  for (const [id, def] of Object.entries(defs)) {
    const text = JSON.stringify(def);
    assert.ok(!forbidden.test(text), `${id} leaks protocol detail: ${text.slice(0, 200)}`);
  }
});

test('every generated capability is well-formed for Homey', () => {
  for (const [id, def] of Object.entries(defs)) {
    assert.match(id, /^eufy_[a-z0-9_]+$/, `${id} is not a safe capability id`);
    assert.ok(['boolean', 'number', 'string', 'enum'].includes(def.type), `${id} has type ${def.type}`);
    assert.ok(def.title?.en, `${id} has no English title`);
    assert.equal(typeof def.getable, 'boolean');
    assert.equal(typeof def.setable, 'boolean');
  }
});

test('no 0-100 slider has the unit "%", which Homey multiplies by 100', () => {
  for (const [id, def] of Object.entries(defs)) {
    if (def.uiComponent === 'slider' && def.max === 100) assert.notEqual(def.units?.en, '%', id);
  }
});

test('every generated enum declares its options', () => {
  for (const [id, def] of Object.entries(defs)) {
    if (def.type !== 'enum') continue;
    assert.ok(Array.isArray(def.values) && def.values.length, `${id} is an enum with no values`);
    for (const v of def.values) assert.ok(v.id !== undefined && v.title?.en, `${id} has a malformed option`);
  }
});

test('string capabilities are not logged to Insights', () => {
  for (const [id, def] of Object.entries(defs)) {
    if (def.type === 'string') assert.equal(def.insights, false, `${id} charts a string`);
  }
});

test('a writable boolean is a button, and still reports its state', () => {
  // Both forms hold state — Homey's own volume_mute is a getable, setable boolean button — so
  // choosing button over toggle costs no readback. Losing `getable` would. A tile-hidden toggle is
  // the exception: it keeps the capability (and its Flow cards) but shows no button, so `null`.
  const writableBooleans = Object.entries(defs).filter(
    ([id, d]) => d.type === 'boolean' && d.setable && id !== SNAPSHOT_CAPABILITY,
  );
  assert.ok(writableBooleans.length > 0, 'no writable booleans generated');
  for (const [id, def] of writableBooleans) {
    const expected = hiddenIds.has(id) ? null : 'button';
    assert.equal(def.uiComponent, expected, `${id} should render as ${expected}`);
    assert.equal(def.getable, true, `${id} must still report its state`);
  }
});

test('the snapshot button is momentary, so it reports no state at all', () => {
  // The one writable boolean that is an ACTION rather than a setting: a press runs a capture, and
  // there is no "snapshot state" to read back afterwards. `getable: true` would invent one — the trap
  // the RTSP publish switch fell into, where the tile showed a value nothing kept current — and
  // Insights would chart a button nobody can plot.
  const def = defs[SNAPSHOT_CAPABILITY];
  assert.ok(def, 'the snapshot button has no generated definition');
  assert.equal(def.type, 'boolean');
  assert.equal(def.setable, true, 'a button nobody can press');
  assert.equal(def.getable, false, 'a momentary action was given a state to report');
  assert.equal(def.uiComponent, 'button');
  assert.equal(def.insights, false);
});

const MARKERS = [PTZ_CAPABILITY, STANDALONE_CAPABILITY, ...Object.keys(VACUUM_MARKERS)];

test('a read-only boolean stays a sensor — there is nothing to press', () => {
  for (const [id, def] of Object.entries(defs)) {
    // The markers are the read-only booleans that are not readings: nothing
    // publishes a value into them, so a sensor row would sit blank forever. See the tests below.
    if (def.type !== 'boolean' || def.setable || MARKERS.includes(id)) continue;
    assert.equal(def.uiComponent, 'sensor', `${id} is read-only and should be a sensor`);
  }
});

test('the markers show nothing — they are filters, not controls', () => {
  // They exist so a Flow card can be narrowed to the devices it works on — the pan and tilt cards to
  // a camera that moves, the restart card to a camera that is its own station; Homey narrows a card's
  // device argument by capability and by nothing else. A UI component would put a permanently empty
  // row on the tile.
  for (const id of MARKERS) {
    const def = defs[id];
    assert.ok(def, `${id} has no generated definition`);
    assert.equal(def.type, 'boolean');
    assert.equal(def.setable, false, `${id}: a marker nobody should be able to write`);
    assert.equal(def.uiComponent, null, `${id}: the marker was given a tile row`);
    assert.equal(def.insights, false, `${id}: a marker with no value was charted`);
  }
});

/**
 * Every capability the runtime can install has a definition on disk.
 *
 * The reconcile is all-or-nothing: Homey validates a device's whole capability array on every
 * `addCapability` and `removeCapability`, so ONE id the app does not define answers `Invalid
 * Capability` with a 404 for all of them — the device can then neither gain a capability nor shed
 * one. That is what a generator reading a different source than `capabilitiesFor` costs.
 *
 * So the reads are rebuilt here from the SDK's member tables the way the SDK's own `readDescriptor`
 * builds them — independently of the passes `gen-capabilities` makes — and every id the mapper
 * returns for them must be a standard Homey capability or a file this app generated.
 */
test('the generated set covers every capability the mapper can install', () => {
  const details: Detail[] = Object.entries(CAPABILITY_MODULES as Readonly<Record<string, Module>>).map(
    ([capability, module]) => ({
      capability,
      reads: Object.entries(module.members ?? {})
        .filter(([, m]) => m?.type && !m.writeOnly && !m.unexposed)
        .map(([member, m]) => ({
          accessor: member,
          property: m.property ?? member,
          type: m.type!,
          writable: m.write !== undefined || m.writtenElsewhere === true,
          kind: m.decodedKind ?? m.kind,
          unit: m.unit,
          values: m.decodedValues ?? (m.enumValues && Object.keys(m.enumValues).map(Number)),
          labels: m.enumValues,
        })),
      // The write-only setters, whose members have no getter to be found among the reads, and every
      // event, so the detection alarms are swept too.
      actions: writeOnlyMembers(capability).map((wo) => ({ name: wo.setter, args: [{ name: wo.arg }] })),
      events: [...new Set([...(module.events ?? []).map((e) => e.emit), ...(module.emits ?? [])])],
    }),
  );

  const missing = capabilitiesFor({ details })
    .capabilities.filter((id) => id.startsWith('eufy_') && !(id in defs));
  assert.deepEqual(missing, [], `installable with no definition on disk: ${missing.join(', ')}`);
});
