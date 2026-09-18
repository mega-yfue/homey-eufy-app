import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { LANGUAGES } from '../tools/i18n.js';

/**
 * The MANIFEST's translations — `app.json`, as Homey renders it.
 *
 * `test/locales.test.ts` guards the other half: `locales/*.json`, the runtime bundle `Homey.__()`
 * reads. Neither surface reaches the other, and only this one is what a person sees on a tile, in a
 * settings page or in the Flow editor.
 *
 * Read from the composed `app.json` rather than the compose sources, because that file is what ships:
 * a translation missing from it is missing from the app whichever source it should have come from.
 */
const manifest = JSON.parse(readFileSync('app.json', 'utf8')) as unknown;

/** One i18n object found in the manifest, with the path that led to it for a legible failure. */
interface Found {
  path: string;
  value: Record<string, string | string[]>;
}

/**
 * Every i18n object in the manifest — an object carrying `en`, whose values are all strings (a
 * label) or all string arrays (the store listing's tags, Homey's one list-valued i18n field).
 */
function i18nObjects(node: unknown, path = ''): Found[] {
  if (Array.isArray(node)) return node.flatMap((item, i) => i18nObjects(item, `${path}[${i}]`));
  if (node === null || typeof node !== 'object') return [];

  const record = node as Record<string, unknown>;
  const values = Object.values(record);
  const isI18n =
    'en' in record &&
    (values.every((v) => typeof v === 'string') ||
      values.every((v) => Array.isArray(v) && v.every((item) => typeof item === 'string')));
  if (isI18n) return [{ path: path || '<root>', value: record as Found['value'] }];

  return Object.entries(record).flatMap(([key, value]) => i18nObjects(value, `${path}.${key}`));
}

const found = i18nObjects(manifest);
const asText = (value: string | string[]) => (Array.isArray(value) ? value.join(' · ') : value);

test('the manifest carries some translations at all', () => {
  // The one that catches a generator silently reverting to English-only: every other test here
  // passes vacuously over an empty list.
  assert.ok(found.length > 1000, `only ${found.length} i18n objects in app.json`);
});

test('a manifest string is translated into every language, or into none', () => {
  // Homey requires English and nothing else — its own schema (`homey-lib`, `i18nObject`) is
  // `required: ["en"]` — so a new string that nobody has translated yet is valid and renders in
  // English. What must never ship is a HALF-translated one: a tile that reads Dutch until the third
  // row is worse than one that reads English throughout.
  for (const { path, value } of found) {
    const languages = Object.keys(value).sort();
    if (languages.length === 1 && languages[0] === 'en') continue;
    assert.deepEqual(
      languages,
      [...LANGUAGES].sort(),
      `${path} (${asText(value['en']!)}) is translated into some languages but not all of them`,
    );
  }
});

test('the manifest is translated, not merely translatable', () => {
  // The companion to the test above: English-only is allowed per string, so this is what stops that
  // allowance from quietly becoming the whole manifest. The number is a floor, not a target — raise
  // it when a release translates more, never lower it to make a red build green.
  const english = found.filter(({ value }) => Object.keys(value).length === 1);
  assert.ok(
    english.length <= 8,
    `${english.length} manifest strings carry English alone:\n  ${english
      .map(({ path, value }) => `${path} (${asText(value['en']!)})`)
      .join('\n  ')}\n\nTranslate them with \`homey app translate --file …\`.`,
  );
});

test('no translation in the manifest is empty', () => {
  for (const { path, value } of found) {
    for (const [lang, text] of Object.entries(value)) {
      const parts = Array.isArray(text) ? text : [text];
      assert.ok(parts.length, `${path}.${lang} is an empty list`);
      for (const part of parts) assert.ok(part.trim(), `${path}.${lang} is empty`);
    }
  }
});

test('one English string has one translation everywhere it appears', () => {
  // "Off" is written 52 times across the manifest by four different passes. A second spelling of it
  // in one language is the drift this catches — and the reason `expand` keys what it restores by the
  // English, so every copy of one string is filled in from the same place.
  const seen = new Map<string, Found>();
  for (const entry of found) {
    const english = asText(entry.value['en']!);
    const first = seen.get(english);
    if (!first) {
      seen.set(english, entry);
      continue;
    }
    assert.deepEqual(
      entry.value,
      first.value,
      `"${english}" is translated differently at ${entry.path} and ${first.path}`,
    );
  }
});

test("Homey's Flow markup survives translation", () => {
  // `[[arg]]` names a card argument and `!{{a|b}}` is the inversion a condition card renders as
  // "is"/"is not". A language that dropped or renamed one gives a card that reads wrong there, and a
  // `titleFormatted` missing an argument fails `homey app validate --level=verified` outright.
  const args = (text: string) => [...text.matchAll(/\[\[([a-z0-9_]+)\]\]/gi)].map((m) => m[1]!).sort();
  const inversions = (text: string) => (text.match(/!\{\{[^}]*\|[^}]*\}\}/g) ?? []).length;

  for (const { path, value } of found) {
    const english = asText(value['en']!);
    if (!args(english).length && !inversions(english)) continue;
    for (const lang of LANGUAGES) {
      const text = asText(value[lang]!);
      assert.deepEqual(args(text), args(english), `${path}.${lang} does not name the same arguments`);
      assert.equal(
        inversions(text),
        inversions(english),
        `${path}.${lang} lost or gained an "!{{…|…}}" inversion`,
      );
    }
  }
});

test('no translation is left as its English source', () => {
  // Identical is not wrong — a brand name, a loanword, a unit symbol and a search tag are all the
  // same word in more than one language. Listing the ones that ARE identical is what stops a string
  // nobody got round to translating from hiding among them.
  const sameWordSomewhere = new Set([
    // eufy's own product, effect and feature names, this app's name, and the literal value a Flow
    // token carries — none of which are translated in any language.
    'Anker Eufy', 'eufy', 'anker', 'homebase', 'robovac', 'HomeBase', 'HomeBase & hubs',
    'Beacon', 'Boost IQ', 'BoostIQ', 'Chord', 'Circuit', 'Ding', 'Live Photo', 'MaxPro', 'Presto',
    'Turbo', 'Max', 'Smart Displays', 'personDetected',
    // An example name and an example address, which read the same everywhere.
    'Alex', 'you@example.com',
    // Units and symbols.
    '%', '°', 's', 'h', 'min', 'MB',
    // Loanwords and technical terms that several of these languages have taken as they are.
    'App', 'Effect', 'Error', 'Full HD (1080P)', 'HD (720P)', 'Keypads', 'Normal', 'Password',
    'Person', 'Privacy', 'Robot', 'Scene', 'Spotlight', 'Standard', 'Volume', 'Water', 'Zone',
  ]);

  for (const { path, value } of found) {
    const english = asText(value['en']!);
    for (const lang of LANGUAGES) {
      if (lang === 'en') continue;
      if (asText(value[lang]!) !== english) continue;
      assert.ok(
        sameWordSomewhere.has(english),
        `${path}.${lang} is still the English "${english}" — translate it, or add it to this test's list`,
      );
    }
  }
});
