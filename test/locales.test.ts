import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

type Bundle = Record<string, Record<string, string>>;

const files = readdirSync('locales').filter((f) => f.endsWith('.json'));
const bundles = new Map<string, Bundle>(
  files.map((f) => [f.replace('.json', ''), JSON.parse(readFileSync(`locales/${f}`, 'utf8')) as Bundle]),
);
const flatten = (b: Bundle) =>
  Object.entries(b).flatMap(([section, keys]) => Object.keys(keys).map((k) => `${section}.${k}`));

test('the languages the old apps shipped are all carried forward', () => {
  // A migrating user keeps their language; losing it is a visible regression from the app they had.
  for (const lang of ['en', 'nl', 'de', 'fr', 'da', 'es', 'it', 'no', 'sv', 'pl', 'ru', 'ko']) {
    assert.ok(bundles.has(lang), `missing locale: ${lang}`);
  }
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
    'settings/index.html',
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
