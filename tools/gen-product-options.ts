/**
 * Generate `lib/product-options.generated.ts`: the options of every property whose domain the SDK resolves
 * per product, from eufy's own thing descriptions.
 *
 *   npx tsx tools/gen-product-options.ts <corpus>   write the file
 *
 * `<corpus>` is a directory holding `things/<product>.json`, one thing description per product, as eufy's
 * cloud serves them. Not part of `npm run verify`: the corpus is not in this repository.
 *
 * Which properties: every SDK member that declares the thing identifiers it reads (`thing`) and resolves
 * its options per device (`enumValuesFor`) instead of declaring them (`enumValues`). For each, a product's
 * options are the first of those identifiers its description lists, the entries of its `eunmList` that
 * carry a label, keyed by the app's own UI value: what the SDK reads, writes and labels at runtime.
 *
 * Written per property: the union of every product's options with one English label per value (the most
 * common readable label eufy gives it), and each distinct option set a product lists, so a device can be
 * given a picker that names exactly its own.
 *
 * A value's label is per set, from the products listing exactly that set: the same raw tier means different
 * things on different products (on one, 102 is auto infrared; on another, plain infrared).
 *
 * Two options of one set can carry the same label: `nightvision_type_new` names both 101 and 102
 * `night_vision_infrared`. Each entry's `associatedValue` is the raw value it writes, and the product's
 * other identifier names the same raw value too (`nightvision_type`: "INFRARED" for raw 3, "Auto Night
 * Vision" for raw 1), so a duplicate takes the label the other identifier gives its raw value.
 */

import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CAPABILITY_MODULES } from '@mega-yfue/eufy-sdk';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'lib', 'product-options.generated.ts');

/** eufy's misspellings in its own labels, corrected word by word where they would reach a picker. */
const SPELLING: Readonly<Record<string, string>> = {
  Hight: 'High',
  UItra: 'Ultra',
};

interface Member {
  thing?: readonly string[];
  enumValuesFor?: unknown;
  enumValues?: unknown;
  type?: string;
  property?: string;
}

interface Entry {
  value?: unknown;
  desc?: unknown;
  associatedValue?: unknown;
}

const corpus = process.argv[2];
if (!corpus) {
  console.error('usage: npx tsx tools/gen-product-options.ts <corpus directory holding things/*.json>');
  process.exit(1);
}

/** Each product's description, by product code. */
const products = readdirSync(join(corpus, 'things'))
  .filter((f) => f.endsWith('.json'))
  .sort()
  .map((f) => {
    const thing = JSON.parse(readFileSync(join(corpus, 'things', f), 'utf8')) as {
      properties?: {
        identifier?: string;
        data_type?: { specs?: { eunmList?: Entry[] } };
      }[];
    };
    return new Map((thing.properties ?? []).map((p) => [p.identifier, p.data_type?.specs?.eunmList]));
  });

/** The members to cover: identifiers declared, options resolved per product. */
const members: { key: string; identifiers: readonly string[] }[] = [];
for (const [capability, module] of Object.entries(
  CAPABILITY_MODULES as Readonly<Record<string, { members?: Record<string, Member> }>>,
)) {
  for (const [name, m] of Object.entries(module.members ?? {})) {
    if (!m?.thing?.length || typeof m.enumValuesFor !== 'function' || m.enumValues || m.type === 'bool') continue;
    members.push({
      key: `${capability}.${m.property ?? name}`,
      identifiers: m.thing,
    });
  }
}

/**
 * A label as a picker shows it: eufy's misspellings corrected, and a shouted word ("OFF", "INFRARED") in
 * sentence case. An abbreviation of two letters ("HD") stays as written.
 */
function readable(label: string): string {
  const fixed = label.replace(/\b[A-Za-z]+\b/g, (word) => SPELLING[word] ?? word);
  return /^[A-Z][A-Z &]{2,}$/.test(fixed) ? fixed[0]! + fixed.slice(1).toLowerCase() : fixed;
}

/** The label a value is shown with: the most common readable one, else the most common key made readable. */
function labelOf(counts: Map<string, number>): string {
  const ranked = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const plain = ranked.find(([label]) => !label.includes('_'));
  if (plain) return readable(plain[0]);
  const words = ranked[0]![0]
    .replace(/^night_vision_/, '')
    .split('_')
    .join(' ');
  return words[0]!.toUpperCase() + words.slice(1);
}

/** Label counts per value, added to as products are read. */
type Tally = Map<number, Map<string, number>>;

function count(tally: Tally, value: number, label: string): void {
  const counts = tally.get(value) ?? new Map<string, number>();
  counts.set(label, (counts.get(label) ?? 0) + 1);
  tally.set(value, counts);
}

/** One option set, with what the products listing exactly it call each value, and the other identifier's names. */
interface SetTally {
  values: number[];
  labels: Tally;
  others: Tally;
}

const out: Record<
  string,
  {
    options: Record<number, string>;
    sets: { values: number[]; labels: Record<number, string> }[];
  }
> = {};
for (const { key, identifiers } of members) {
  const union: Tally = new Map();
  const sets = new Map<string, SetTally>();
  for (const described of products) {
    const id = identifiers.find((i) => described.has(i));
    if (!id) continue;
    const named = (described.get(id) ?? []).filter(
      (e) => String(e.desc ?? '').trim() && /^-?\d+$/.test(String(e.value)),
    );
    if (!named.length) continue;
    const values = [...new Set(named.map((e) => Number(e.value)))].sort((a, b) => a - b);
    const set = sets.get(values.join(',')) ?? {
      values,
      labels: new Map(),
      others: new Map(),
    };
    sets.set(values.join(','), set);
    for (const e of named) {
      const label = String(e.desc).trim();
      count(union, Number(e.value), label);
      count(set.labels, Number(e.value), label);
      for (const other of identifiers.filter((i) => i !== id)) {
        const same = (described.get(other) ?? []).find(
          (o) => e.associatedValue !== undefined && String(o.associatedValue) === String(e.associatedValue),
        );
        const alt = String(same?.desc ?? '').trim();
        if (alt) count(set.others, Number(e.value), alt);
      }
    }
  }
  if (!union.size) continue;
  const options: Record<number, string> = Object.fromEntries(
    [...union].sort((a, b) => a[0] - b[0]).map(([v, c]) => [v, labelOf(c)]),
  );
  out[key] = {
    options,
    sets: [...sets.values()]
      .sort((a, b) => a.values.join(',').localeCompare(b.values.join(',')))
      .map(({ values, labels, others }) => {
        const named: Record<number, string> = Object.fromEntries(values.map((v) => [v, labelOf(labels.get(v)!)]));
        for (const v of values) {
          const twin = values.some((w) => w !== v && named[w] === named[v]);
          const alt = others.get(v);
          if (twin && alt) named[v] = labelOf(alt);
        }
        return { values, labels: named };
      }),
  };
}

const body = `/**
 * GENERATED by \`npx tsx tools/gen-product-options.ts <corpus>\` from the thing descriptions of ${products.length}
 * products (${basename(corpus)}). Do not edit by hand: change the generator and rerun it.
 *
 * Per property whose options the SDK resolves per product: every option any product lists, with its most
 * common label, and each distinct set a product lists, labelled by the products listing exactly that set.
 * See \`PRODUCT_OPTIONS\` and \`productVariantId\` in lib/capability-map.ts.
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
`;
writeFileSync(OUT, body);
console.log(
  `wrote ${Object.keys(out).length} properties: ${Object.entries(out)
    .map(([k, v]) => `${k} (${v.sets.length} sets)`)
    .join(', ')}`,
);
