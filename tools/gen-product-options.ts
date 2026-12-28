/**
 * Generate `lib/product-options.generated.ts`: the options of every property whose domain the SDK resolves per
 * product, and the products able to have each property only a description can give, from the SDK's catalog of
 * eufy's thing descriptions (`@mega-yfue/eufy-sdk/catalog`).
 *
 *   npx tsx tools/gen-product-options.ts           write the file
 *   npx tsx tools/gen-product-options.ts --check   fail if the file is out of date (CI)
 *
 * Read at build time only: the catalog is build data the SDK's runtime never loads, and this app's runtime reads
 * the few kilobytes written here instead of it.
 *
 * Which properties: every SDK member that declares the thing identifiers it reads (`thing`) and resolves its
 * options per device (`enumValuesFor`). Per property it writes every option any product lists, with its label,
 * and each distinct option set a product lists, labelled by the products listing exactly that set, because one
 * value means different things on different products.
 *
 * A property a product's description types `bool` lists no options; the SDK reads it as 0 Off and 1 On, and so
 * does the set written for those products.
 *
 * A product's list is the first of the member's identifiers its description names, as the SDK reads it: a list
 * of a later identifier counts only for the products no earlier one covers. Two options of one list can carry the
 * same label (101 and 102 are both `night_vision_infrared` on some cameras); each then takes the label the same
 * products' other identifier gives the value it stores (`wireValues`).
 */

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CAPABILITY_MODULES } from '@mega-yfue/eufy-sdk';
import { catalog } from '@mega-yfue/eufy-sdk/catalog';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'lib', 'product-options.generated.ts');
const check = process.argv.includes('--check');

/** eufy's misspellings in its own option labels, corrected word by word. */
const SPELLING: Readonly<Record<string, string>> = { Hight: 'High', UItra: 'Ultra' };

/** Whether an option label is a translation key (`night_vision_daylike`) rather than text. */
function isKey(label: string): boolean {
  return /^[a-z0-9]+(_[a-z0-9]+)+$/.test(label);
}

/**
 * An option label as a picker shows it. A key loses the words every key of its list starts with (`keyPrefix`)
 * and reads as words; a shouted word ("OFF", "INFRARED") goes to sentence case, a two-letter abbreviation ("HD")
 * stays; eufy's misspellings are corrected.
 */
function readable(label: string, keyPrefix = ''): string {
  const trimmed = label.trim();
  if (isKey(trimmed)) {
    const words = trimmed.slice(trimmed.startsWith(keyPrefix) ? keyPrefix.length : 0).split('_').join(' ');
    return words ? words[0]!.toUpperCase() + words.slice(1) : trimmed;
  }
  const fixed = trimmed.replace(/\b[A-Za-z]+\b/g, (word) => SPELLING[word] ?? word);
  return /^[A-Z][A-Z &]{2,}$/.test(fixed) ? fixed[0]! + fixed.slice(1).toLowerCase() : fixed;
}

/** The words (`a_b_`) every key-shaped label of a list starts with, so the rest is what tells them apart. */
function keyPrefixOf(labels: readonly string[]): string {
  const keys = labels.map((l) => l.trim()).filter(isKey).map((l) => l.split('_'));
  if (keys.length < 2) return '';
  const shared: string[] = [];
  for (let i = 0; keys.every((k) => k.length > i + 1 && k[i] === keys[0]![i]); i++) shared.push(keys[0]![i]!);
  return shared.length ? `${shared.join('_')}_` : '';
}

/** One catalog variant: an option list as some products' descriptions state it. */
interface Variant {
  type?: string;
  options?: readonly (readonly [string, string])[];
  wireValues?: Readonly<Record<string, string>>;
  products: readonly string[];
}

/** An identifier's option variants, most-stated first; with `wire`, each option by the value the device stores. */
function variantsOf(identifier: string, wire = false): Variant[] {
  const all = ((catalog.properties as Readonly<Record<string, readonly Variant[]>>)[identifier] ?? [])
    .filter((v) => v.options?.length)
    .map((v) => (wire ? { ...v, options: v.options!.map(([o, label]) => [v.wireValues?.[o] ?? o, label] as const) } : v));
  return [...all].sort((a, b) => b.products.length - a.products.length);
}

/** The label each option value carries most often across `variants`, weighted by their products. */
function commonLabels(variants: readonly Variant[]): Map<string, string> {
  const counts = new Map<string, Map<string, number>>();
  for (const v of variants) {
    for (const [value, label] of v.options ?? []) {
      const c = counts.get(value) ?? new Map<string, number>();
      c.set(label.trim(), (c.get(label.trim()) ?? 0) + v.products.length);
      counts.set(value, c);
    }
  }
  return new Map(
    [...counts].map(([value, c]) => [value, [...c].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]![0]]),
  );
}

/** The label another of `identifiers` gives stored value `wire` on any of `products`, or `undefined`. */
function otherLabel(identifiers: readonly string[], own: string, products: readonly string[], wire?: string): string | undefined {
  if (wire === undefined) return undefined;
  for (const identifier of identifiers.filter((i) => i !== own)) {
    const variants = variantsOf(identifier);
    const prefix = keyPrefixOf([...commonLabels(variants).values()]);
    for (const v of variants) {
      if (!v.products.some((p) => products.includes(p))) continue;
      const value = Object.entries(v.wireValues ?? {}).find(([, w]) => w === wire)?.[0];
      const label = v.options?.find(([o]) => o === value)?.[1]?.trim();
      if (label) return readable(label, prefix);
    }
  }
  return undefined;
}

/** The options the SDK reads a `bool` property as. */
const BOOL_OPTIONS: Readonly<Record<number, string>> = { 0: 'Off', 1: 'On' };

/** The products whose description types `identifier` as `bool`. */
function boolProducts(identifier: string): string[] {
  return ((catalog.properties as Readonly<Record<string, readonly Variant[]>>)[identifier] ?? [])
    .filter((v) => v.type === 'bool')
    .flatMap((v) => v.products);
}

/** One property's whole domain and the option sets its products state. */
interface Domain {
  options: Record<number, string>;
  sets: { values: number[]; labels: Record<number, string> }[];
}

function domainOf(identifiers: readonly string[], wire: boolean): Domain | undefined {
  const options: Record<number, string> = {};
  const sets = new Map<string, { values: number[]; labels: Record<number, string> }>();
  const covered = new Set<string>();
  for (const identifier of identifiers) {
    const variants = variantsOf(identifier, wire);
    if (!variants.length) continue;
    const common = commonLabels(variants);
    const prefix = keyPrefixOf([...common.values()]);
    const text = new Map<string, string>();
    for (const v of variants) {
      for (const [value, label] of v.options ?? []) if (label.trim() && !isKey(label.trim()) && !text.has(value)) text.set(value, label);
    }
    for (const [value, label] of common) {
      if (!/^-?\d+$/.test(value) || !label || Number(value) in options) continue;
      options[Number(value)] = readable(isKey(label) ? (text.get(value) ?? label) : label, prefix);
    }
    for (const v of variants) {
      if (!v.products.some((p) => !covered.has(p))) continue;
      const named = (v.options ?? []).filter(([value, label]) => /^-?\d+$/.test(value) && label.trim());
      if (!named.length) continue;
      const values = named.map(([value]) => Number(value)).sort((x, y) => x - y);
      const key = values.join(',');
      if (sets.has(key)) continue;
      const labels: Record<number, string> = Object.fromEntries(named.map(([value, label]) => [Number(value), readable(label, prefix)]));
      for (const [value, label] of named) {
        const twin = named.some(([w, l]) => w !== value && l.trim() === label.trim());
        const alt = twin ? otherLabel(identifiers, identifier, v.products, v.wireValues?.[value]) : undefined;
        if (alt) labels[Number(value)] = alt;
      }
      sets.set(key, { values, labels });
    }
    const bools = boolProducts(identifier);
    if (bools.some((p) => !covered.has(p)) && !sets.has('0,1') && Object.keys(options).length) {
      sets.set('0,1', { values: [0, 1], labels: { ...BOOL_OPTIONS } });
    }
    for (const v of variants) for (const p of v.products) covered.add(p);
    for (const p of bools) covered.add(p);
  }
  return Object.keys(options).length
    ? { options, sets: [...sets.values()].sort((a, b) => a.values.join(',').localeCompare(b.values.join(','))) }
    : undefined;
}

interface Member {
  thing?: readonly string[];
  enumValuesFor?: unknown;
  readAvailable?: unknown;
  type?: string;
  property?: string;
}

/** Every product some description in the catalog names. */
const catalogued = new Set<string>();
for (const variants of Object.values(catalog.properties as Readonly<Record<string, readonly Variant[]>>)) {
  for (const v of variants) for (const p of v.products) catalogued.add(p);
}

/**
 * Per member whose identifiers are its only evidence (a settings-bundle member: its getter and its write both
 * need the device's description to list one of them), the products whose descriptions list one.
 */
const gated: Record<string, string[]> = {};

const out: Record<string, Domain> = {};
for (const [capability, module] of Object.entries(
  CAPABILITY_MODULES as Readonly<Record<string, { members?: Record<string, Member> }>>,
)) {
  for (const [name, m] of Object.entries(module.members ?? {})) {
    if (m?.thing?.length && typeof m.readAvailable === 'function') {
      const products = new Set<string>();
      for (const identifier of m.thing) {
        for (const v of (catalog.properties as Readonly<Record<string, readonly Variant[]>>)[identifier] ?? []) {
          for (const p of v.products) products.add(p);
        }
      }
      gated[`${capability}.${m.property ?? name}`] = [...products].sort();
    }
    if (!m?.thing?.length || typeof m.enumValuesFor !== 'function' || m.type === 'bool') continue;
    // A settings-bundle member (`readAvailable`) holds the app's own value; any other holds what the device stores.
    const domain = domainOf(m.thing, typeof m.readAvailable !== 'function');
    if (domain) out[`${capability}.${m.property ?? name}`] = domain;
  }
}

const body = `/**
 * GENERATED by \`npx tsx tools/gen-product-options.ts\` from the SDK's thing catalog (corpus ${
  (catalog.source as { corpus?: string }).corpus ?? 'unknown'
}). Do not edit by hand: change the generator and rerun it.
 *
 * Per property whose options the SDK resolves per product: every option any product lists, with its label,
 * and each distinct set a product lists, labelled by the products listing exactly that set. See
 * \`PRODUCT_OPTIONS\` and \`productVariant\` in lib/capability-map.ts.
 */
export const PRODUCT_OPTION_DATA: Readonly<
  Record<
    string,
    {
      readonly options: Readonly<Record<number, string>>;
      readonly sets: readonly { readonly values: readonly number[]; readonly labels: Readonly<Record<number, string>> }[];
    }
  >
> = ${JSON.stringify(out, null, 2)};

/**
 * Per property whose only evidence is the product's description listing its identifiers, the products whose
 * descriptions list one; \`products\` is every product the catalog has a description of. See
 * \`catalogRefusedInstalled\` in lib/capability-map.ts.
 */
export const CATALOG_GATED: {
  readonly products: readonly string[];
  readonly members: Readonly<Record<string, readonly string[]>>;
} = ${JSON.stringify({ products: [...catalogued].sort(), members: gated })};
`;

if (check) {
  const current = existsSync(OUT) ? readFileSync(OUT, 'utf8') : '';
  if (current !== body) {
    console.error('lib/product-options.generated.ts is out of date. Run `npx tsx tools/gen-product-options.ts`.');
    process.exit(1);
  }
  console.log(`product options up to date (${Object.keys(out).length} properties)`);
} else {
  writeFileSync(OUT, body);
  console.log(
    `wrote ${Object.keys(out).length} properties: ${Object.entries(out)
      .map(([k, v]) => `${k} (${v.sets.length} sets)`)
      .join(', ')}`,
  );
}
