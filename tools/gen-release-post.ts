/**
 * Write the release post for a version, ready to paste.
 *
 * Reads the release note out of `.homeychangelog.json` — the one Athom's version action wrote — and
 * asks git for the commit subjects between that release's tag and the one before it, so the post and
 * the App Store changelog cannot drift apart. `tools/release-post.ts` does the rendering.
 *
 * The output is a draft: the commit log carries work no user can see, and trimming it is the one
 * judgement this cannot make.
 *
 *   npx tsx tools/gen-release-post.ts                    the newest release, in English
 *   npx tsx tools/gen-release-post.ts --version 0.9.1    a named release
 *   npx tsx tools/gen-release-post.ts --lang nl          write the post in another language
 *   npx tsx tools/gen-release-post.ts --no-translations  drop the collapsed other languages
 *   npx tsx tools/gen-release-post.ts --since v0.8.1     override the range the changes come from
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LANGUAGES, type Language, type Translated } from './i18n.js';
import { renderPost } from './release-post.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const arg = (name: string): string | undefined => {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? undefined : process.argv[i + 1];
};

const changelog = JSON.parse(readFileSync(join(ROOT, '.homeychangelog.json'), 'utf8')) as Record<
  string,
  Partial<Translated>
>;
const manifest = JSON.parse(readFileSync(join(ROOT, '.homeycompose', 'app.json'), 'utf8')) as {
  name: Translated;
  support: string;
};

const order = (v: string) => v.split('.').map(Number);
const released = Object.keys(changelog).sort((a, b) => {
  const [x, y] = [order(a), order(b)];
  return (x[0]! - y[0]!) || (x[1]! - y[1]!) || (x[2]! - y[2]!);
});

const lang = (arg('lang') ?? 'en') as Language;
if (!LANGUAGES.includes(lang)) throw new Error(`not a language this app ships: ${lang}`);

const version = arg('version') ?? released.at(-1);
if (!version) throw new Error('.homeychangelog.json holds no release');
const entry = changelog[version];
if (!entry) throw new Error(`no changelog entry for ${version} — release it first`);

const git = (...args: string[]) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();

/**
 * Where a release sits in the history.
 *
 * The version workflow tags `v0.9.1` and commits `chore(release): v0.9.1` together, and a clone does
 * not always carry the tags — CI checks out without them, and so does a fresh worktree. The commit
 * is the fallback because it is in the history itself. Neither found (a release being written now)
 * leaves the range open at that end.
 */
const boundary = (v: string) => {
  try {
    return git('rev-parse', '--verify', '--quiet', `v${v}^{commit}`);
  } catch {
    const commit = git('log', '--format=%H', '--fixed-strings', `--grep=chore(release): v${v}`, '-1');
    return commit || undefined;
  }
};

const previous = released[released.indexOf(version) - 1];
const from = arg('since') ?? (previous ? boundary(previous) : undefined);
const to = boundary(version) ?? 'HEAD';
const range = from ? `${from}..${to}` : to;

const changes = execFileSync('git', ['log', '--no-merges', '--format=%s', range], { cwd: ROOT, encoding: 'utf8' })
  .split('\n')
  .filter(Boolean);

process.stdout.write(
  renderPost(
    { app: manifest.name[lang], version, entry, changes, support: manifest.support },
    { lang, translations: !process.argv.includes('--no-translations') },
  ),
);
