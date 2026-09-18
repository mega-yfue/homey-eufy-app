/**
 * The app's manifest translations — for the part of the manifest a generator writes.
 *
 * Two surfaces carry user-facing English and neither is reached by `locales/*.json`: the MANIFEST
 * (driver names, settings, capability titles, Flow cards, the store listing) is static JSON that
 * Homey renders itself, and it is translated by carrying every language inside each `{ "en": … }`
 * object. `locales/` is the RUNTIME bundle — what `Homey.__()` looks up — and is unrelated.
 *
 * A hand-written compose file needs nothing from this module: write the twelve languages into the
 * file, which is Homey's own i18n and the thing a reader of that file can see. This exists for the
 * manifest a person cannot edit — the 164 generated capability files and the nine generated Flow
 * files, rewritten from scratch on every run, which is 95% of the manifest's i18n objects. Their
 * translations live here, keyed by the English the generator produced, and each generator runs its
 * output through {@link expand} before writing. `tools/` is `.homeyignore`d, so this catalogue
 * costs the app bundle nothing.
 *
 * A Flow card's title is not a fixed string — it is a capability name dropped into a sentence — so
 * those are {@link PATTERNS}, translated as grammar once rather than as 500 composed strings. That
 * is also what keeps "Set Night Vision" and "Night Vision" agreeing with one another in a language
 * whose verb goes last.
 */

import { readFileSync } from 'node:fs';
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

/**
 * The sentence a Flow card is built from, per language, with `{name}` where the capability's own
 * title goes and `{value}`/`{state}` where Homey's argument tokens go.
 *
 * Homey's two markups are load-bearing and survive translation verbatim: `[[arg]]` names an argument
 * (a card whose `titleFormatted` drops one fails `verified`), and `!{{a|b}}` is the inversion a
 * condition card renders as "is" / "is not" — the halves are translated, the syntax is not.
 */
export type PatternKey =
  | 'setAction'
  | 'setActionFormatted'
  | 'toggleAction'
  | 'toggleActionFormatted'
  | 'toggleCondition'
  | 'valueCondition'
  | 'valueConditionFormatted'
  | 'thresholdCondition'
  | 'thresholdConditionFormatted'
  | 'valueTrigger'
  | 'valueTriggerFormatted';

export const PATTERNS: Readonly<Record<PatternKey, Translated>> = {
  setAction: {
    en: 'Set {name}',
    nl: '{name} instellen',
    de: '{name} einstellen',
    fr: 'Régler {name}',
    da: 'Indstil {name}',
    es: 'Ajustar {name}',
    it: 'Imposta {name}',
    no: 'Still inn {name}',
    sv: 'Ställ in {name}',
    pl: 'Ustaw {name}',
    ru: 'Задать {name}',
    ko: '{name} 설정',
  },
  setActionFormatted: {
    en: 'Set {name} to {value}',
    nl: '{name} instellen op {value}',
    de: '{name} auf {value} einstellen',
    fr: 'Régler {name} sur {value}',
    da: 'Indstil {name} til {value}',
    es: 'Ajustar {name} a {value}',
    it: 'Imposta {name} su {value}',
    no: 'Still inn {name} til {value}',
    sv: 'Ställ in {name} på {value}',
    pl: 'Ustaw {name} na {value}',
    ru: 'Задать {name}: {value}',
    ko: '{name}을(를) {value}(으)로 설정',
  },
  toggleAction: {
    en: 'Turn {name} on or off',
    nl: '{name} aan- of uitzetten',
    de: '{name} ein- oder ausschalten',
    fr: 'Allumer ou éteindre {name}',
    da: 'Tænd eller sluk {name}',
    es: 'Encender o apagar {name}',
    it: 'Accendi o spegni {name}',
    no: 'Slå {name} på eller av',
    sv: 'Slå på eller av {name}',
    pl: 'Włącz lub wyłącz {name}',
    ru: 'Включить или выключить {name}',
    ko: '{name} 켜기 또는 끄기',
  },
  toggleActionFormatted: {
    en: 'Turn {name} {state}',
    nl: 'Zet {name} {state}',
    de: 'Schalte {name} {state}',
    fr: 'Mettre {name} sur {state}',
    da: 'Slå {name} {state}',
    es: 'Poner {name} en {state}',
    it: 'Imposta {name} su {state}',
    no: 'Slå {name} {state}',
    sv: 'Slå {name} {state}',
    pl: 'Ustaw {name} na {state}',
    ru: 'Установить {name}: {state}',
    ko: '{name} {state}',
  },
  toggleCondition: {
    en: '{name} is !{{on|off}}',
    nl: '{name} is !{{aan|uit}}',
    de: '{name} ist !{{ein|aus}}',
    fr: '{name} est !{{activé|désactivé}}',
    da: '{name} er !{{tændt|slukket}}',
    es: '{name} está !{{encendido|apagado}}',
    it: '{name} è !{{acceso|spento}}',
    no: '{name} er !{{på|av}}',
    sv: '{name} är !{{på|av}}',
    pl: '{name} jest !{{włączone|wyłączone}}',
    ru: '{name} !{{включено|выключено}}',
    ko: '{name}이(가) !{{켜짐|꺼짐}}',
  },
  valueCondition: {
    en: '{name} !{{is|is not}}',
    nl: '{name} !{{is|is niet}}',
    de: '{name} !{{ist|ist nicht}}',
    fr: '{name} !{{est|n’est pas}}',
    da: '{name} !{{er|er ikke}}',
    es: '{name} !{{es|no es}}',
    it: '{name} !{{è|non è}}',
    no: '{name} !{{er|er ikke}}',
    sv: '{name} !{{är|är inte}}',
    pl: '{name} !{{jest|nie jest}}',
    ru: '{name} !{{равно|не равно}}',
    ko: '{name}이(가) !{{임|아님}}',
  },
  valueConditionFormatted: {
    en: '{name} !{{is|is not}} {value}',
    nl: '{name} !{{is|is niet}} {value}',
    de: '{name} !{{ist|ist nicht}} {value}',
    fr: '{name} !{{est|n’est pas}} {value}',
    da: '{name} !{{er|er ikke}} {value}',
    es: '{name} !{{es|no es}} {value}',
    it: '{name} !{{è|non è}} {value}',
    no: '{name} !{{er|er ikke}} {value}',
    sv: '{name} !{{är|är inte}} {value}',
    pl: '{name} !{{jest|nie jest}} {value}',
    ru: '{name} !{{равно|не равно}} {value}',
    ko: '{name}이(가) {value} !{{임|아님}}',
  },
  thresholdCondition: {
    en: '{name} is !{{above|below}}',
    nl: '{name} is !{{hoger dan|lager dan}}',
    de: '{name} ist !{{über|unter}}',
    fr: '{name} est !{{supérieur à|inférieur à}}',
    da: '{name} er !{{over|under}}',
    es: '{name} está !{{por encima de|por debajo de}}',
    it: '{name} è !{{sopra|sotto}}',
    no: '{name} er !{{over|under}}',
    sv: '{name} är !{{över|under}}',
    pl: '{name} jest !{{powyżej|poniżej}}',
    ru: '{name} !{{выше|ниже}}',
    ko: '{name}이(가) !{{초과|미만}}',
  },
  thresholdConditionFormatted: {
    en: '{name} is !{{above|below}} {value}',
    nl: '{name} is !{{hoger dan|lager dan}} {value}',
    de: '{name} ist !{{über|unter}} {value}',
    fr: '{name} est !{{supérieur à|inférieur à}} {value}',
    da: '{name} er !{{over|under}} {value}',
    es: '{name} está !{{por encima de|por debajo de}} {value}',
    it: '{name} è !{{sopra|sotto}} {value}',
    no: '{name} er !{{over|under}} {value}',
    sv: '{name} är !{{över|under}} {value}',
    pl: '{name} jest !{{powyżej|poniżej}} {value}',
    ru: '{name} !{{выше|ниже}} {value}',
    ko: '{name}이(가) {value} !{{초과|미만}}',
  },
  valueTrigger: {
    en: '{name} changed',
    nl: '{name} is veranderd',
    de: '{name} hat sich geändert',
    fr: '{name} a changé',
    da: '{name} blev ændret',
    es: '{name} cambió',
    it: '{name} è cambiato',
    no: '{name} endret seg',
    sv: '{name} ändrades',
    pl: '{name} zmieniło się',
    ru: '{name} изменилось',
    ko: '{name} 변경됨',
  },
  valueTriggerFormatted: {
    en: '{name} became {value}',
    nl: '{name} werd {value}',
    de: '{name} wurde {value}',
    fr: '{name} est devenu {value}',
    da: '{name} blev {value}',
    es: '{name} pasó a {value}',
    it: '{name} è diventato {value}',
    no: '{name} ble {value}',
    sv: '{name} blev {value}',
    pl: '{name} zmieniło się na {value}',
    ru: '{name} стало {value}',
    ko: '{name}이(가) {value}(으)로 변경됨',
  },
};

/** `tools/translations/<lang>.json` — the English string as it is generated, to its translation. */
type Catalogue = Readonly<Record<string, string>>;

const CATALOGUES: ReadonlyMap<Language, Catalogue> = new Map(
  LANGUAGES.filter((lang) => lang !== 'en').map((lang) => [
    lang,
    JSON.parse(readFileSync(join(ROOT, 'tools', 'translations', `${lang}.json`), 'utf8')) as Catalogue,
  ]),
);

/**
 * English strings no catalogue had, gathered across a whole run.
 *
 * Collected rather than thrown on, so one run names every gap instead of the first — a generator
 * that stopped at the first missing string would need running once per new label.
 */
const missing = new Map<string, Set<Language>>();

/**
 * Every language for one English string, English included. An unknown string falls back to English.
 *
 * `optional` is for a caller where an untranslated string is not a defect rather than a build
 * failure — a report, as against a generator writing the manifest.
 */
export function translate(en: string, optional = false): Translated {
  const out = { en } as Translated;
  for (const lang of LANGUAGES) {
    if (lang === 'en') continue;
    const value = CATALOGUES.get(lang)?.[en];
    if (value) out[lang] = value;
    else {
      out[lang] = en;
      if (optional) continue;
      const langs = missing.get(en) ?? new Set<Language>();
      langs.add(lang);
      missing.set(en, langs);
    }
  }
  return out;
}

/** The same for a list field, translating each entry on its own. */
export function translateList(items: readonly string[], optional = false): TranslatedList {
  const translated = items.map((item) => translate(item, optional));
  return Object.fromEntries(
    LANGUAGES.map((lang) => [lang, translated.map((item) => item[lang])]),
  ) as TranslatedList;
}

/**
 * One Flow-card sentence, in every language: the {@link PATTERNS} entry with the capability's own
 * translated title dropped into `{name}`, and Homey's argument tokens into `{value}`/`{state}`.
 */
export function fill(key: PatternKey, name: Translated, args: Readonly<Record<string, string>> = {}): Translated {
  const out = {} as Translated;
  for (const lang of LANGUAGES) {
    let text = PATTERNS[key][lang].replace('{name}', name[lang]);
    for (const [slot, token] of Object.entries(args)) text = text.replace(`{${slot}}`, token);
    out[lang] = text;
  }
  return out;
}

/** A JSON value as it appears in a compose file, before or after translation. */
type Node = string | number | boolean | null | Node[] | { [key: string]: Node };

/**
 * An i18n object carrying English only — what a generator writes and what a compose file is authored
 * with. An object that already names a second language has been translated and is left alone.
 */
function untranslated(node: Record<string, Node>): boolean {
  const keys = Object.keys(node);
  return keys.length === 1 && keys[0] === 'en';
}

/**
 * Fill in every language on every `{ "en": … }` object in a tree, in place of the English alone.
 *
 * The one pass every generator shares: it hands `expand` the cards or the capability definition it
 * just built, on the way to disk. Structure, key order and every non-i18n value are left exactly as
 * they were, so the only diff is the added languages.
 */
export function expand<T>(node: T, optional = false): T {
  return walk(node as Node, optional) as T;
}

function walk(node: Node, optional: boolean): Node {
  if (Array.isArray(node)) return node.map((item) => walk(item, optional));
  if (node === null || typeof node !== 'object') return node;

  const record = node as Record<string, Node>;
  if (untranslated(record)) {
    const value = record['en'];
    if (typeof value === 'string') return translate(value, optional) as unknown as Node;
    if (Array.isArray(value) && value.every((item) => typeof item === 'string')) {
      return translateList(value as string[], optional) as unknown as Node;
    }
  }
  return Object.fromEntries(Object.entries(record).map(([key, value]) => [key, walk(value, optional)]));
}

/**
 * Fail the run naming every English string no catalogue covers.
 *
 * Called by each generator once its whole output is built, so a new label is reported alongside the
 * file to add it to rather than one per run.
 */
export function assertTranslated(): void {
  if (!missing.size) return;
  console.error(
    `${missing.size} string(s) have no translation. Add them to tools/translations/<lang>.json:\n`,
  );
  for (const [en, langs] of [...missing].sort(([a], [b]) => a.localeCompare(b))) {
    console.error(`  ${JSON.stringify(en)}\n    missing: ${[...langs].sort().join(', ')}`);
  }
  process.exit(1);
}

/** The strings collected so far, for a tool that reports rather than fails. */
export function missingStrings(): string[] {
  return [...missing.keys()].sort((a, b) => a.localeCompare(b));
}
