import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { LANGUAGES } from '../tools/i18n.js';

type Bundle = Record<string, Record<string, string>>;

const files = readdirSync('locales').filter((f) => f.endsWith('.json'));
const bundles = new Map<string, Bundle>(
  files.map((f) => [f.replace('.json', ''), JSON.parse(readFileSync(`locales/${f}`, 'utf8')) as Bundle]),
);
const flatten = (b: Bundle) =>
  Object.entries(b).flatMap(([section, keys]) => Object.keys(keys).map((k) => `${section}.${k}`));

test('the languages the old apps shipped are all carried forward', () => {
  // A migrating user keeps their language; losing it is a visible regression from the app they had.
  // `LANGUAGES` is the same list the MANIFEST is translated into — the runtime bundle and what Homey
  // renders itself never differ on which languages this app ships.
  for (const lang of LANGUAGES) {
    assert.ok(bundles.has(lang), `missing locale: ${lang}`);
  }
  assert.equal(bundles.size, LANGUAGES.length, 'locales/ holds a language the app does not ship');
});

test('every language has exactly the keys English has', () => {
  const english = flatten(bundles.get('en')!).sort();
  for (const [lang, bundle] of bundles) {
    assert.deepEqual(flatten(bundle).sort(), english, `${lang} has drifted from en`);
  }
});

test('no translation is left empty or as a copy of its key', () => {
  for (const [lang, bundle] of bundles) {
    for (const [section, keys] of Object.entries(bundle)) {
      for (const [key, value] of Object.entries(keys)) {
        assert.ok(typeof value === 'string' && value.trim(), `${lang}: ${section}.${key} is empty`);
        assert.notEqual(value, `${section}.${key}`, `${lang}: ${section}.${key} is untranslated`);
      }
    }
  }
});

test('every key a view or the code asks for exists in English', () => {
  // The one that catches a renamed key: a lookup that resolves to nothing renders blank.
  const sources = [
    '.homeycompose/drivers/pair/country/index.html',
    '.homeycompose/drivers/pair/captcha/index.html',
    '.homeycompose/drivers/pair/welcome/index.html',
    'lib/device-base.ts',
    'lib/driver-base.ts',
  ];
  const english = new Set(flatten(bundles.get('en')!));
  for (const file of sources) {
    const text = readFileSync(file, 'utf8');
    for (const m of text.matchAll(/(?:Homey\.__|homey\.__)\(\s*'([a-z0-9_.]+)'/gi)) {
      assert.ok(english.has(m[1]!), `${file} asks for "${m[1]}", which en.json does not have`);
    }
  }
});

test('every key a pair view reaches through its own helpers exists in English', () => {
  // The custom views do not call `Homey.__` with a literal: each wraps it in a `translate(id, key)` or
  // `text(key, fallback)` helper so a lookup that fails leaves the English markup standing. That
  // indirection also hides the key from the check above, which is how a renamed one would slip
  // through — every string in those views is reached this way.
  const english = new Set(flatten(bundles.get('en')!));
  for (const view of ['country', 'captcha', 'welcome']) {
    const html = readFileSync(`.homeycompose/drivers/pair/${view}/index.html`, 'utf8');
    const keys = [
      ...html.matchAll(/\btranslate\(\s*'[^']+'\s*,\s*'([a-z0-9_.]+)'/gi),
      ...html.matchAll(/\btext\(\s*'([a-z0-9_.]+)'/gi),
    ].map((m) => m[1]!);
    assert.ok(keys.length, `${view} resolves no translations at all — has the helper been renamed?`);
    for (const key of keys) {
      assert.ok(english.has(key), `${view} asks for "${key}", which en.json does not have`);
    }
  }
});
