import { test } from 'vitest';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { pickerRows } from '../lib/widget.js';

/** Every directory under `widgets/` — the widgets this app actually ships. */
const widgets = readdirSync('widgets', { withFileTypes: true })
  .filter((e) => e.isDirectory())
  .map((e) => e.name)
  .sort();

const compose = (id: string) =>
  JSON.parse(readFileSync(`widgets/${id}/widget.compose.json`, 'utf8')) as {
    settings?: { id: string; type: string }[];
    api?: Record<string, { method: string; path: string }>;
  };

/**
 * The pickers `app.ts` wires up, read out of its own table.
 *
 * A source-level read rather than a run of `registerWidgets()`, because what this guards is the
 * table: it names widgets and settings as strings, and nothing else checks that those strings are
 * real. A wrong name fails at runtime inside a try/catch, which is exactly how the stale
 * `getWidget('camera')` survived for two releases.
 */
function registered(): { widget: string; setting: string; drivers: string[] }[] {
  const app = readFileSync('app.ts', 'utf8');
  const table = app.slice(app.indexOf('for (const [widget, setting, drivers] of ['));
  const devicePickers = [...table.slice(0, table.indexOf('] as const)')).matchAll(/\["(\w+)", "(\w+)", \[([^\]]*)\]\]/g)].map(
    (m) => ({
      widget: m[1]!,
      setting: m[2]!,
      drivers: [...m[3]!.matchAll(/"(\w+)"/g)].map((d) => d[1]!),
    }),
  );
  // The effect pickers, which offer the account's light gallery rather than a device.
  const effects = app.slice(app.indexOf('for (const [widget, setting] of ['));
  const effectPickers = [...effects.slice(0, effects.indexOf('] as const)')).matchAll(/\["(\w+)", "(\w+)"\]/g)].map(
    (m) => ({ widget: m[1]!, setting: m[2]!, drivers: [] }),
  );
  return [...devicePickers, ...effectPickers];
}

test('the app ships more than the one widget it started with', () => {
  // Not a count for its own sake: `registerWidgets` and the preview generator both once hard-coded `guard` as
  // the only kind, so this file is worth nothing on a repository with a single widget in it.
  assert.ok(widgets.length >= 2, `only ${widgets.join(', ')} found`);
});

test('every widget ships the files Homey needs to render it', () => {
  for (const id of widgets) {
    for (const file of ['widget.compose.json', 'api.ts', 'public/index.html', 'preview-light.png', 'preview-dark.png']) {
      assert.ok(existsSync(`widgets/${id}/${file}`), `widgets/${id} has no ${file}`);
    }
  }
});

test('every API route a widget declares has a handler behind it', () => {
  // The compose file names the handler; `api.ts` exports it. A mismatch is a 404 the dashboard reports
  // as an empty widget, with nothing in the app log to say why.
  for (const id of widgets) {
    const api = readFileSync(`widgets/${id}/api.ts`, 'utf8');
    for (const route of Object.keys(compose(id).api ?? {})) {
      assert.match(api, new RegExp(`async ${route}\\(`), `widgets/${id}/api.ts does not export ${route}`);
    }
  }
});

test('every device picker a widget offers is wired up in app.ts', () => {
  // An autocomplete with no listener is a settings field that never suggests anything, so the widget
  // can never be pointed at a device — and Homey reports nothing.
  const pickers = registered();
  for (const id of widgets) {
    for (const setting of compose(id).settings ?? []) {
      if (setting.type !== 'autocomplete') continue;
      assert.ok(
        pickers.some((p) => p.widget === id && p.setting === setting.id),
        `no picker registered for ${id}.${setting.id}`,
      );
    }
  }
});

test('no picker is registered for a widget or a driver that is not there', () => {
  // The stale-`getWidget('camera')` failure, as a test: `getWidget` throws for a widget the app does
  // not ship, and it threw before the guard widget's own picker was reached.
  const drivers = readdirSync('drivers', { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  for (const picker of registered()) {
    assert.ok(widgets.includes(picker.widget), `app.ts registers a picker for ${picker.widget}, which is not shipped`);
    const settings = (compose(picker.widget).settings ?? []).map((s) => s.id);
    assert.ok(settings.includes(picker.setting), `${picker.widget} has no ${picker.setting} setting`);
    for (const driver of picker.drivers) {
      assert.ok(drivers.includes(driver), `${picker.widget}'s picker searches ${driver}, which is not a driver`);
    }
  }
});

test('every widget preview has a generator behind it', () => {
  // The previews are a generated surface with no `--check` of their own, so this is what says a new
  // widget's pictures are drawn rather than copied from the widget before it.
  const gen = readFileSync('tools/gen-widget-previews.ts', 'utf8');
  const listed = gen.slice(gen.indexOf('const WIDGETS = ['));
  for (const id of widgets) {
    assert.match(listed.slice(0, listed.indexOf(']')), new RegExp(`'${id}'`), `gen-widget-previews.ts does not draw ${id}`);
  }
});

test('a widget asks the device whether a press lands, and the device asks both sources', () => {
  // The bug this pins: `this.bindings` is replaced wholesale on every reconcile while capability
  // listeners accumulate and are never removed. A pass that described a device thinly therefore
  // leaves the tile's picker working off a listener it already has, and a widget that gated itself on
  // the bindings alone greyed out a control the tile was still pressing — on a robot whose verbs were
  // installed the whole time.
  const base = readFileSync('lib/device-base.ts', 'utf8');
  const canWrite = base.slice(base.indexOf('canWrite(id: string): boolean'));
  const body = canWrite.slice(0, canWrite.indexOf('\n  }'));
  assert.match(body, /this\.bindings\.get\(id\)\?\.writable/, 'canWrite ignores the current binding');
  assert.match(body, /this\.writeListeners\?\.has\(id\)/, 'canWrite ignores the listeners already registered');

  for (const id of widgets) {
    const api = readFileSync(`widgets/${id}/api.ts`, 'utf8');
    assert.ok(!/\.bindings\b/.test(api), `widgets/${id}/api.ts reaches past canWrite into the bindings`);
  }
});

test('a picker offers every paired device of its drivers, from the app\'s own index', () => {
  // The report this pins: a paired robot vacuum missing from the vacuum widget's picker, which was
  // built on Homey's per-driver device list. The index holds a device from the start of its `onInit`.
  const robot = (name: string, tile = 'vacuum') => ({ getName: () => name, driver: { id: tile } });
  const devices: [string, ReturnType<typeof robot>][] = [
    ['T2110P0000000001', robot('Upstairs')],
    ['T2110P0000000002', robot('Kitchen robot')],
    ['T8000P0000000001', robot('Front door', 'doorbell')],
  ];
  assert.deepEqual(pickerRows(devices, ['vacuum'], ''), [
    { id: 'T2110P0000000002', name: 'Kitchen robot' },
    { id: 'T2110P0000000001', name: 'Upstairs' },
  ]);
  assert.deepEqual(pickerRows(devices, ['vacuum'], ' kitch '), [{ id: 'T2110P0000000002', name: 'Kitchen robot' }]);
  assert.deepEqual(pickerRows(devices, ['camera', 'doorbell'], '').map((r) => r.name), ['Front door']);
  // A device not yet named answers its serial rather than dropping out.
  assert.deepEqual(pickerRows([['T2110P0000000003', { driver: { id: 'vacuum' } }]], ['vacuum'], ''), [
    { id: 'T2110P0000000003', name: 'T2110P0000000003' },
  ]);
});

test('the pickers in app.ts read the app\'s device index, not Homey\'s driver lists', () => {
  const app = readFileSync('app.ts', 'utf8');
  const register = app.slice(app.indexOf('private registerWidgets(): void {'));
  const body = register.slice(0, register.indexOf('\n  }\n'));
  assert.match(body, /pickerRows\(widgetDevices\(\{ app: this \}\)/);
  assert.ok(!body.includes('getDevices()'), 'a picker is built on getDriver().getDevices() again');
});
