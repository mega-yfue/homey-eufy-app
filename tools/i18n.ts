/**
 * Put a generated manifest file's other languages back, from the manifest itself.
 *
 * Two surfaces carry user-facing English and neither is reached by `locales/*.json`: the MANIFEST
 * (driver names, settings, capability titles, Flow cards, the store listing) is static JSON that
 * Homey renders itself, and it is translated by carrying every language inside each `{ "en": … }`
 * object. `locales/` is the RUNTIME bundle — what `Homey.__()` looks up — and is unrelated.
 *
 * Homey requires English and nothing else. Its own manifest schema (`homey-lib`, `i18nObject`) is
 * `required: ["en"]` with every other language optional, so an untranslated string is valid and
 * renders in English. Translating is therefore a quality choice this app makes, not a build rule.
 *
 * Every translation lives in a compose file, beside the English it translates — Homey's own i18n,
 * visible to whoever opens the file. A file written by hand needs nothing from this module.
 *
 * The generated files cannot be written that way: `gen-capabilities` and `gen-flow` rebuild their
 * 173 files from scratch on every run, so whatever they do not re-emit is gone. {@link expand} is
 * how they re-emit it — it reads the committed manifest, keys every translation it finds by its
 * English, and puts them back. A string already in the manifest survives regeneration verbatim; a
 * NEW one is written in English alone, for `homey app translate` to fill in (see AGENTS.md).
 *
 * Reading the manifest to write the manifest sounds circular and is not: the English is derived from
 * the SDK afresh on every run and is what decides which entry is looked up, so a renamed property
 * drops its old translation and comes back untranslated rather than keeping the wrong words.
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The languages this app ships, and the same list `test/locales.test.ts` holds `locales/` to.
 *
 * Every language the apps this one replaces shipped is carried forward: a migrating user keeps their
 * language, and losing it is a visible regression from the app they had.
 */
export const LANGUAGES = ['en', 'nl', 'de', 'fr', 'da', 'es', 'it', 'no', 'sv', 'pl', 'ru', 'ko'] as const;

export type Language = (typeof LANGUAGES)[number];

/**
 * Each language's own name for itself.
 *
 * A release post carries its translations collapsed behind a label, and the reader who needs one has
 * not yet found their language — so the label is "Nederlands" rather than "Dutch". Kept here because
 * this module holds the one list of the twelve; nothing else names them.
 */
export const LANGUAGE_NAMES: Readonly<Record<Language, string>> = {
  en: 'English',
  nl: 'Nederlands',
  de: 'Deutsch',
  fr: 'Français',
  da: 'Dansk',
  es: 'Español',
  it: 'Italiano',
  no: 'Norsk',
  sv: 'Svenska',
  pl: 'Polski',
  ru: 'Русский',
  ko: '한국어',
};

/** One user-facing string, in every language. Homey's own name for this shape is an i18n object. */
export type Translated = Record<Language, string>;

/** The same, for the one manifest field that holds a list — the store listing's search tags. */
export type TranslatedList = Record<Language, string[]>;

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** A JSON value as it appears in a compose file, before or after translation. */
type Node = string | number | boolean | null | Node[] | { [key: string]: Node };

/** Every compose file translations are read back from — generated and hand-written alike. */
function manifestSources(): string[] {
  const files = ['.homeycompose/app.json', '.homeycompose/drivers/templates/eufy.json'].map((file) =>
    join(ROOT, file),
  );

  const capabilities = join(ROOT, '.homeycompose', 'capabilities');
  if (existsSync(capabilities)) {
    for (const file of readdirSync(capabilities)) {
      if (file.endsWith('.json')) files.push(join(capabilities, file));
    }
  }

  const drivers = join(ROOT, 'drivers');
  if (existsSync(drivers)) {
    for (const tile of readdirSync(drivers)) {
      files.push(join(drivers, tile, 'driver.compose.json'));
      files.push(join(drivers, tile, 'driver.flow.compose.json'));
    }
  }

  const widgets = join(ROOT, 'widgets');
  if (existsSync(widgets)) {
    for (const widget of readdirSync(widgets)) {
      files.push(join(widgets, widget, 'widget.compose.json'));
    }
  }

  return files.filter((file) => existsSync(file));
}

/** The key a list-valued i18n object is stored under — its English entries, in order. */
const listKey = (items: readonly string[]): string => items.join('\u0000');

/**
 * Every translation the committed manifest holds, keyed by its English.
 *
 * Read from the hand-written files as well as the generated ones, so a string a person translated
 * once is not translated differently somewhere else. First writer wins: a second, different
 * translation of one English string is drift rather than a choice, and `manifest-locales.test.ts`
 * reports it against the whole composed `app.json` instead of this module guessing which was meant.
 */
function catalogue(): ReadonlyMap<string, Translated | TranslatedList> {
  const found = new Map<string, Translated | TranslatedList>();

  const walk = (node: Node): void => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (node === null || typeof node !== 'object') return;

    const record = node as Record<string, Node>;
    const english = record['en'];

    if (typeof english === 'string' && LANGUAGES.every((lang) => typeof record[lang] === 'string')) {
      if (!found.has(english)) {
        found.set(english, Object.fromEntries(LANGUAGES.map((l) => [l, record[l]])) as Translated);
      }
      return;
    }

    const isList = (value: Node): value is string[] =>
      Array.isArray(value) && value.every((item) => typeof item === 'string');
    if (isList(english) && LANGUAGES.every((lang) => isList(record[lang]!))) {
      const key = listKey(english);
      if (!found.has(key)) {
        found.set(key, Object.fromEntries(LANGUAGES.map((l) => [l, record[l]])) as TranslatedList);
      }
      return;
    }

    Object.values(record).forEach(walk);
  };

  for (const file of manifestSources()) {
    try {
      walk(JSON.parse(readFileSync(file, 'utf8')) as Node);
    } catch {
      // A malformed or half-written compose file is the business of whatever writes it. This pass
      // only reads, and a file it cannot parse simply contributes no translations.
    }
  }
  return found;
}

const KNOWN = catalogue();

/** English strings the manifest holds no translation for, gathered across a whole run. */
const missing = new Set<string>();

/**
 * An i18n object carrying English only — what a generator builds. One that already names a second
 * language has been translated and is left exactly as it is.
 */
function untranslated(node: Record<string, Node>): boolean {
  const keys = Object.keys(node);
  return keys.length === 1 && keys[0] === 'en';
}

/**
 * Put every known language back on every `{ "en": … }` object in a tree.
 *
 * The one pass both generators share: each hands `expand` the cards or the capability definition it
 * just built, on the way to disk. Structure, key order and every non-i18n value are left exactly as
 * they were, so the only diff is the restored languages. A string the manifest does not already
 * carry stays English and is recorded for {@link reportUntranslated}.
 */
export function expand<T>(node: T): T {
  return walk(node as Node) as T;
}

function walk(node: Node): Node {
  if (Array.isArray(node)) return node.map(walk);
  if (node === null || typeof node !== 'object') return node;

  const record = node as Record<string, Node>;
  if (untranslated(record)) {
    const value = record['en'];
    if (typeof value === 'string') {
      const hit = KNOWN.get(value);
      if (hit) return hit as unknown as Node;
      missing.add(value);
      return record;
    }
    if (Array.isArray(value) && value.every((item) => typeof item === 'string')) {
      const hit = KNOWN.get(listKey(value as string[]));
      if (hit) return hit as unknown as Node;
      missing.add((value as string[]).join(' · '));
      return record;
    }
  }
  return Object.fromEntries(Object.entries(record).map(([key, value]) => [key, walk(value)]));
}

/**
 * Name every string this run left in English, and say how to translate it.
 *
 * A warning, not a failure. Homey renders an untranslated string in English, so the file is valid
 * and publishable as it stands — and the English has to reach the file before anything can
 * translate it, so failing here would leave no way to produce the file that needs translating.
 */
export function reportUntranslated(): void {
  if (!missing.size) return;
  const languages = LANGUAGES.filter((lang) => lang !== 'en').join(',');
  console.warn(`\n${missing.size} new string(s) written in English alone:\n`);
  for (const en of missingStrings()) console.warn(`  ${JSON.stringify(en)}`);
  console.warn('\nTranslate the file that holds them, then commit it:\n');
  console.warn(`  homey app translate --file "$PWD/<file>" --languages ${languages}\n`);
}

/** The strings collected so far, for a caller that reports rather than warns. */
export function missingStrings(): string[] {
  return [...missing].sort((a, b) => a.localeCompare(b));
}
