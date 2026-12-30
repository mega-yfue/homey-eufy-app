/**
 * Keep the copies in the widget pages in step.
 *
 * A widget page is one static file: it cannot import a script another widget shares, and Homey serves
 * nothing outside a widget's own `public/`. So each page carries its own copy of the helpers it uses,
 * and the mower page is the vacuum page with its words changed. Hand-kept, those copies drift — a fix
 * to `escape()` has to be made five times and nothing notices the one that was missed.
 *
 *   - `tools/widget-shared.js` is the source of every shared helper. A page that declares one gets
 *     this text for it; a page that does not is left alone.
 *   - `widgets/vacuum/public/index.html` is the source of the mower page, through {@link MOWER}.
 *
 *   tsx tools/sync-widgets.ts           rewrite the pages
 *   tsx tools/sync-widgets.ts --check   fail if a page is out of date (CI)
 */

import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const WIDGETS = join(ROOT, 'widgets');
const page = (widget: string): string => join(WIDGETS, widget, 'public', 'index.html');

/** One top-level helper in a page's script: a single line, or everything to its closing brace. */
const HELPER = /^  function (\w+)\(.*(?:\}$|\{$\n[\s\S]*?^  \}$)/gm;

const shared = new Map(
  [...readFileSync(join(ROOT, 'tools', 'widget-shared.js'), 'utf8').matchAll(HELPER)].map((m) => [m[1]!, m[0]]),
);

/**
 * What turns the vacuum page into the mower page, in order. Every entry must find something to
 * change: a phrase reworded in the vacuum page then fails here instead of leaving the mower page
 * quietly saying "robot vacuum".
 */
const MOWER: readonly (readonly [RegExp, string])[] = [
  [/Robot vacuum/g, 'Robot mower'],
  [/robot vacuum/g, 'robot mower'],
  // A mower has no verb that starts a job and reports no activity: see widgets/mower/api.ts.
  [/>Clean<\/button>/g, '>Resume</button>'],
  [/'Waiting for the robot…'/g, "''"],
  [/\['Cleaning', /g, "['Mowing', "],
  [/\['Spot cleaning', /g, "['Spot mowing', "],
  [/reported the clean commands/g, 'reported its commands'],
  [/a robot cleaning that is gone/g, 'a mower working that is gone'],
  [/settings\.vacuum/g, 'settings.mower'],
  // The badge: the page's own `robot` glyph becomes the mower's, which the same page does not carry.
  [
    /'robot': '[^']*'/g,
    `'mower': '<path d="M8.416.223a.5.5 0 0 0-.832 0l-3 4.5A.5.5 0 0 0 5 5.5h.098L3.076 8.735A.5.5 0 0 0 3.5 9.5h.191l-1.638 3.276a.5.5 0 0 0 .447.724H7V16h2v-2.5h4.5a.5.5 0 0 0 .447-.724L12.31 9.5h.191a.5.5 0 0 0 .424-.765L10.902 5.5H11a.5.5 0 0 0 .416-.777zM6.437 4.758A.5.5 0 0 0 6 4.5h-.066L8 1.401 10.066 4.5H10a.5.5 0 0 0-.424.765L11.598 8.5H11.5a.5.5 0 0 0-.447.724L12.69 12.5H3.309l1.638-3.276A.5.5 0 0 0 4.5 8.5h-.098l2.022-3.235a.5.5 0 0 0 .013-.507"/>'`,
  ],
  // Every remaining mention, bar the "robot mower" made above.
  [/\brobot\b(?! mower)/g, 'mower'],
];

const expected = new Map<string, string>();
for (const entry of readdirSync(WIDGETS, { withFileTypes: true })) {
  if (!entry.isDirectory() || entry.name === 'mower') continue;
  const html = readFileSync(page(entry.name), 'utf8');
  expected.set(entry.name, html.replace(HELPER, (own, name: string) => shared.get(name) ?? own));
}

let mower = expected.get('vacuum')!;
for (const [from, to] of MOWER) {
  // A function, so a `$` in the replacement is never read as a pattern.
  const next = mower.replace(from, () => to);
  if (next === mower) throw new Error(`sync-widgets: ${String(from)} no longer matches the vacuum page`);
  mower = next;
}
expected.set('mower', mower);

const stale = [...expected].filter(([widget, html]) => readFileSync(page(widget), 'utf8') !== html);
if (process.argv.includes('--check')) {
  if (stale.length) {
    console.error('Widget pages are out of date. Run `npm run sync:widgets`.\n');
    for (const [widget] of stale) console.error(`  changed: widgets/${widget}/public/index.html`);
    process.exit(1);
  }
  console.log(`widget pages up to date (${expected.size})`);
} else {
  for (const [widget, html] of stale) writeFileSync(page(widget), html);
  console.log(`synced ${stale.length} of ${expected.size} widget pages`);
}
