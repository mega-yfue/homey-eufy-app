/**
 * The release post — the App Store changelog turned into something a maintainer can paste.
 *
 * A release already writes two records, and neither reaches a user who is not looking for it: the
 * `.homeychangelog.json` entry Homey shows inside the App Store, and the commits behind it. The post
 * is the third: one message for the Homey Community topic, the repository's release notes or a
 * forum reply, built from those two so the three cannot say different things.
 *
 * Rendering only. The CLI in `gen-release-post.ts` reads the changelog and asks git for the commit
 * subjects; everything here is a pure function over what it found, so a spec passes literals.
 *
 * The output is a DRAFT. `changes` is the commit log, and a commit log carries work no user can see —
 * trim it before posting rather than teaching this to guess which line was user-facing.
 */

import { LANGUAGES, LANGUAGE_NAMES, translate, type Language, type Translated } from './i18n.js';

/** What a post is built from. `entry` is one `.homeychangelog.json` value: the release note, translated. */
export interface Release {
  /** The app's name as the store lists it, in the language the post is written in. */
  app: string;
  version: string;
  entry: Partial<Translated>;
  /** Commit subjects since the previous release, newest first. */
  changes: string[];
  /** Where a reader reports a problem. */
  support: string;
}

export interface PostOptions {
  /** The language the post itself is written in. The rest are collapsed below it. */
  lang?: Language;
  /** Append every other language the entry carries, each behind a `[details]` toggle. */
  translations?: boolean;
}

/**
 * The post's own English, and the only English it holds.
 *
 * A reader who set Homey to their language reads the release note in it — the changelog entry is
 * translated like every other manifest string — so the sentences around it are translated the same
 * way, through `tools/translations/`. `test/release-post.test.ts` is what holds the three to twelve
 * languages; a gap would otherwise show as one English line in the middle of a Dutch post.
 */
export const COPY = {
  changes: 'What changed',
  update: 'Homey updates installed apps by itself, so this one arrives on its own once the App Store has it.',
  support: 'Something not working? Tell me here, or open an issue:',
} as const;

/**
 * A commit subject the way the post says it.
 *
 * Merges and the release bump are dropped — the first is branch bookkeeping and the second is this
 * release itself. A conventional-commit prefix (`fix:`, `feat(media):`) is house notation, so it goes
 * and the sentence behind it is capitalised. Order is the caller's; duplicates, which a revert or a
 * cherry-pick leaves behind, are collapsed to the first.
 */
export function summarize(subjects: readonly string[]): string[] {
  const kept: string[] = [];
  for (const subject of subjects) {
    const line = subject.trim();
    if (!line || /^Merge /.test(line) || /^chore\(release\)/i.test(line) || /^Revert /.test(line)) continue;
    const stripped = line.replace(/^[a-z]+(\([^)]*\))?!?:\s*/i, '');
    const sentence = stripped.charAt(0).toUpperCase() + stripped.slice(1);
    if (!kept.includes(sentence)) kept.push(sentence);
  }
  return kept;
}

/**
 * The post, as Markdown.
 *
 * Discourse — which is what the Homey Community forum runs — renders `[details="…"]` as a collapsed
 * section and leaves the Markdown inside it alone, so every language fits in one post instead of
 * twelve. Anywhere else the tags show as literal text and the translations simply read as labelled
 * paragraphs, which is why nothing above them depends on the forum.
 */
export function renderPost(release: Release, options: PostOptions = {}): string {
  const lang = options.lang ?? 'en';
  const note = release.entry[lang] ?? release.entry.en ?? '';
  const changes = summarize(release.changes);
  const say = (line: string) => translate(line)[lang];

  const parts: string[] = [`## ${release.app} ${release.version}`];
  if (note) parts.push(note);
  if (changes.length) parts.push([`**${say(COPY.changes)}**`, '', ...changes.map((c) => `- ${c}`)].join('\n'));
  parts.push(say(COPY.update));
  parts.push(`${say(COPY.support)} ${release.support}`);

  if (options.translations ?? true) {
    for (const other of LANGUAGES) {
      if (other === lang) continue;
      const translated = release.entry[other];
      if (!translated) continue;
      parts.push(`[details="${LANGUAGE_NAMES[other]}"]\n${translated}\n[/details]`);
    }
  }

  return `${parts.join('\n\n')}\n`;
}
