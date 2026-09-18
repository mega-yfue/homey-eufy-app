import { test } from 'vitest';
import assert from 'node:assert/strict';
import { renderPost, summarize, COPY, type Release } from '../tools/release-post.js';
import { LANGUAGES } from '../tools/i18n.js';

const release: Release = {
  app: 'Anker Eufy',
  version: '0.9.1',
  entry: {
    en: 'A HomeBase that is online no longer shows as unavailable.',
    nl: 'Een HomeBase die online is, wordt niet langer als niet beschikbaar getoond.',
    de: 'Eine HomeBase, die online ist, wird nicht mehr als nicht verfügbar angezeigt.',
  },
  changes: ['Stop calling a working HomeBase unavailable'],
  support: 'https://github.com/mega-yfue/homey-eufy-app/issues',
};

test('the post leads with the release note the App Store shows', () => {
  const post = renderPost(release);
  assert.ok(post.startsWith('## Anker Eufy 0.9.1\n'));
  assert.ok(post.includes(release.entry.en!));
  assert.ok(post.includes('- Stop calling a working HomeBase unavailable'));
  assert.ok(post.includes(release.support));
});

test('branch bookkeeping and the release bump are not changes a user reads about', () => {
  assert.deepEqual(
    summarize([
      'Merge pull request #18 from mega-yfue/some-branch',
      'Merge remote-tracking branch \'origin/main\'',
      'chore(release): v0.9.1',
      'Revert "Put a snapshot button on the camera tile"',
      'Stop calling a working HomeBase unavailable',
    ]),
    ['Stop calling a working HomeBase unavailable'],
  );
});

test('house notation is dropped and the sentence behind it reads as one', () => {
  assert.deepEqual(summarize(['fix(media): keep the stream from restarting']), [
    'Keep the stream from restarting',
  ]);
});

test('a subject that arrives twice is listed once', () => {
  assert.deepEqual(summarize(['Tell apart the gallery names', 'Tell apart the gallery names']), [
    'Tell apart the gallery names',
  ]);
});

test('every other language rides along collapsed, labelled in its own words', () => {
  const post = renderPost(release);
  assert.ok(post.includes('[details="Nederlands"]'));
  assert.ok(post.includes(release.entry.nl!));
  assert.ok(post.includes('[details="Deutsch"]'));
  assert.ok(!post.includes('[details="English"]'), 'the post is already in English');
  assert.ok(!post.includes('[details="Svenska"]'), 'a language the entry does not carry');
});

test('a post written in another language leads in it and collapses English', () => {
  const post = renderPost({ ...release, app: 'Anker Eufy' }, { lang: 'nl' });
  assert.ok(post.includes(release.entry.nl!.slice(0, 20)));
  assert.ok(post.includes('[details="English"]'));
  assert.ok(!post.includes('[details="Nederlands"]'));
});

test('the translations can be left off for somewhere that has no toggles', () => {
  const post = renderPost(release, { translations: false });
  assert.ok(!post.includes('[details='));
  assert.ok(post.includes(release.entry.en!));
});

test('a release note missing the asked-for language falls back to English rather than an empty post', () => {
  const post = renderPost(release, { lang: 'ko' });
  assert.ok(post.includes(release.entry.en!));
});

test('the post is written in one language, boilerplate included', () => {
  // The release note is translated like every other manifest string, so a reader who set Homey to
  // their language would otherwise get one English heading in the middle of their own.
  for (const line of Object.values(COPY)) {
    assert.deepEqual(Object.keys(line).sort(), [...LANGUAGES].sort(), `${line.en} misses a language`);
    for (const lang of LANGUAGES) {
      if (lang === 'en') continue;
      assert.notEqual(line[lang], line.en, `${lang} has no translation for ${JSON.stringify(line.en)}`);
    }
  }
});

test('the heading of a Dutch post is Dutch', () => {
  const post = renderPost(release, { lang: 'nl', translations: false });
  assert.ok(post.includes(`**${COPY.changes.nl}**`));
  assert.ok(!post.includes(COPY.changes.en));
});
