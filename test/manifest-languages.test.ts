import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { trimLanguages } from '../lib/manifest-languages.js';

test('keeps English and the chosen language, and leaves everything else as it was', () => {
  const manifest = {
    id: 'com.example',
    flow: { actions: [{ id: 'a', title: { en: 'Go', nl: 'Ga', de: 'Los' }, args: [{ name: 'x', values: [{ id: 'en', label: { en: 'One', nl: 'Een', fr: 'Un' } }] }] }] },
    capabilities: { c: { title: { en: 'Only' }, units: { en: 'm', nl: 'm' } } },
    // Not translations: no `en`, a non-string value, a key that is not a language.
    other: { nl: 'x', de: 'y' },
    mixed: { en: 'a', nl: 1 },
    named: { en: 'a', name: 'b' },
  };
  assert.equal(trimLanguages(manifest, 'nl'), 2);
  assert.deepEqual(manifest.flow.actions[0]!.title, { en: 'Go', nl: 'Ga' });
  assert.deepEqual(manifest.flow.actions[0]!.args[0]!.values[0]!.label, { en: 'One', nl: 'Een' });
  assert.deepEqual(manifest.capabilities.c, { title: { en: 'Only' }, units: { en: 'm', nl: 'm' } });
  assert.deepEqual(manifest.other, { nl: 'x', de: 'y' });
  assert.deepEqual(manifest.mixed, { en: 'a', nl: 1 });
  assert.deepEqual(manifest.named, { en: 'a', name: 'b' });
});

test('on the real manifest it removes most of the text and no ids', () => {
  const text = readFileSync(new URL('../app.json', import.meta.url), 'utf8');
  const manifest = JSON.parse(text) as { flow: { actions: { id: string }[] }; capabilities: object };
  const ids = manifest.flow.actions.map((card) => card.id);
  const capabilities = Object.keys(manifest.capabilities);
  assert.ok(trimLanguages(manifest, 'nl') > 1000);
  assert.ok(JSON.stringify(manifest).length < JSON.stringify(JSON.parse(text)).length / 2);
  assert.deepEqual(manifest.flow.actions.map((card) => card.id), ids);
  assert.deepEqual(Object.keys(manifest.capabilities), capabilities);
});
