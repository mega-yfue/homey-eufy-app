/**
 * Drop the translations nobody here reads from the manifest Homey hands the app.
 *
 * The manifest is about 1 MB and four fifths of it is the eleven languages besides English, on every
 * Flow card and capability. Homey's own copy draws the UI; this process only ever reads the current
 * language with English as the fallback (lib/widget.ts, lib/device-base.ts), so the rest is heap held
 * for nothing.
 *
 * shortcut: a language switched while the app runs reads English until the app restarts, upgrade to
 * re-reading app.json if that ever shows.
 */
const LANGUAGE = /^[a-z]{2}$/;

/** A translated string: `en` plus other two-letter languages, every value a string. */
function isTranslation(value: object): value is Record<string, string> {
  const entries = Object.entries(value);
  return 'en' in value && entries.every(([key, text]) => LANGUAGE.test(key) && typeof text === 'string');
}

/** Delete every language but English and `keep` from `node`, in place. Answers how many strings went. */
export function trimLanguages(node: unknown, keep: string): number {
  if (typeof node !== 'object' || node === null) return 0;
  if (!Array.isArray(node) && isTranslation(node)) {
    let dropped = 0;
    for (const language of Object.keys(node)) {
      if (language === 'en' || language === keep) continue;
      delete node[language];
      dropped += 1;
    }
    return dropped;
  }
  let dropped = 0;
  for (const child of Object.values(node)) dropped += trimLanguages(child, keep);
  return dropped;
}
