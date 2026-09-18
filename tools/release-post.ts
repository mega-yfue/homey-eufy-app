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

import { LANGUAGES, LANGUAGE_NAMES, type Language, type Translated } from './i18n.js';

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
 * The post's own three sentences, in every language.
 *
 * A reader who set Homey to their language reads the release note in it — the changelog entry
 * carries every language like the rest of the manifest — so the sentences around it are written the
 * same way, here, beside the English they translate. `test/release-post.test.ts` holds all three to
 * the twelve; a gap would otherwise show as one English line in the middle of a Dutch post.
 */
export const COPY: Readonly<Record<'changes' | 'update' | 'support', Translated>> = {
  changes: {
    en: "What changed",
    nl: "Wat er is veranderd",
    de: "Was sich geändert hat",
    fr: "Ce qui a changé",
    da: "Hvad der er ændret",
    es: "Qué ha cambiado",
    it: "Cosa è cambiato",
    no: "Hva som er endret",
    sv: "Vad som har ändrats",
    pl: "Co się zmieniło",
    ru: "Что изменилось",
    ko: "변경 사항",
  },
  update: {
    en: "Homey updates installed apps by itself, so this one arrives on its own once the App Store has it.",
    nl: "Homey werkt geïnstalleerde apps zelf bij, dus deze versie komt vanzelf binnen zodra de App Store hem heeft.",
    de: "Homey aktualisiert installierte Apps von selbst, diese Version kommt also von allein, sobald der App Store sie hat.",
    fr: "Homey met à jour les apps installées tout seul : cette version arrivera d'elle-même dès que l'App Store l'aura.",
    da: "Homey opdaterer installerede apps af sig selv, så denne version kommer helt af sig selv, når App Store har den.",
    es: "Homey actualiza las apps instaladas por sí solo, así que esta versión llegará sola en cuanto esté en la App Store.",
    it: "Homey aggiorna da sé le app installate, quindi questa versione arriverà da sola non appena sarà nell'App Store.",
    no: "Homey oppdaterer installerte apper selv, så denne versjonen kommer av seg selv når App Store har den.",
    sv: "Homey uppdaterar installerade appar av sig själv, så den här versionen kommer av sig själv när App Store har den.",
    pl: "Homey sam aktualizuje zainstalowane aplikacje, więc ta wersja pojawi się samoczynnie, gdy trafi do App Store.",
    ru: "Homey сам обновляет установленные приложения, поэтому эта версия придёт сама, как только появится в App Store.",
    ko: "Homey가 설치된 앱을 자동으로 업데이트하므로 App Store에 올라오면 이 버전도 저절로 설치됩니다.",
  },
  support: {
    en: "Something not working? Tell me here, or open an issue:",
    nl: "Werkt er iets niet? Laat het hier weten of maak een issue aan:",
    de: "Etwas funktioniert nicht? Schreib es hier oder melde ein Issue:",
    fr: "Quelque chose ne fonctionne pas ? Dites-le ici ou ouvrez un ticket :",
    da: "Virker noget ikke? Sig til her, eller opret et issue:",
    es: "¿Algo no funciona? Cuéntamelo aquí o abre una incidencia:",
    it: "Qualcosa non funziona? Scrivilo qui o apri una segnalazione:",
    no: "Er det noe som ikke virker? Si fra her, eller opprett en sak:",
    sv: "Är det något som inte fungerar? Säg till här, eller skapa ett ärende:",
    pl: "Coś nie działa? Napisz tutaj lub zgłoś problem:",
    ru: "Что-то не работает? Напишите здесь или создайте issue:",
    ko: "작동하지 않는 것이 있나요? 여기에 알려주거나 이슈를 등록해 주세요:",
  },
};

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
  const say = (line: Translated) => line[lang];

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
