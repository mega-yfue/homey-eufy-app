import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  FALLBACK_COUNTRIES, FALLBACK_COUNTRY, REGION_URL,
  fetchRegions, isCountryCode, normaliseCountry, parseRegions,
} from '../lib/region.js';

test('the list is read from eufy’s own published file', () => {
  assert.equal(REGION_URL, 'https://mysecurity.eufylife.com/region.json');
});

test('eufy’s real shape is parsed — { data: [{ name, phoneCode, code }] }', () => {
  // The confirmed shape, verbatim from https://mysecurity.eufylife.com/region.json.
  const real = {
    data: [
      { name: 'Netherlands', phoneCode: '31', code: 'NL' },
      { name: 'United States', phoneCode: '1', code: 'US' },
      { name: 'Réunion Island', phoneCode: '262', code: 'RE' },
    ],
  };
  assert.deepEqual(parseRegions(real), [
    { id: 'NL', label: 'Netherlands' },
    { id: 'RE', label: 'Réunion Island' },
    { id: 'US', label: 'United States' },
  ]);
});

test('phoneCode is ignored — only the code reaches the SDK', () => {
  // eufy's phone codes are wrong in places (Armenia carries American Samoa's), and they are for
  // formatting a number, not for routing. Nothing downstream should ever see them.
  const parsed = parseRegions({ data: [{ name: 'Armenia', phoneCode: '1684', code: 'AM' }] });
  assert.deepEqual(parsed, [{ id: 'AM', label: 'Armenia' }]);
  assert.ok(!('phoneCode' in parsed[0]));
});

test('a flat array of entries is parsed', () => {
  assert.deepEqual(
    parseRegions([{ country_code: 'NL', country_name: 'Netherlands' }, { country_code: 'US', country_name: 'United States' }]),
    [{ id: 'NL', label: 'Netherlands' }, { id: 'US', label: 'United States' }],
  );
});

test('the list is found however eufy wraps it', () => {
  const expected = [{ id: 'NL', label: 'Netherlands' }];
  for (const shape of [
    { data: [{ code: 'NL', name: 'Netherlands' }] },
    { regions: [{ region_code: 'NL', region_name: 'Netherlands' }] },
    { data: { regions: [{ regionCode: 'nl', regionName: 'Netherlands' }] } },
    { NL: 'Netherlands' },
  ]) {
    assert.deepEqual(parseRegions(shape), expected, `failed on ${JSON.stringify(shape)}`);
  }
});

test('codes are upper-cased and entries de-duplicated', () => {
  assert.deepEqual(
    parseRegions([{ code: 'nl', name: 'Netherlands' }, { code: 'NL', name: 'Nederland' }]),
    [{ id: 'NL', label: 'Netherlands' }],
  );
});

test('an entry with a code but no name stays selectable', () => {
  assert.deepEqual(parseRegions([{ code: 'NL' }]), [{ id: 'NL', label: 'NL' }]);
});

test('entries with no usable code are dropped rather than guessed at', () => {
  assert.deepEqual(parseRegions([{ name: 'Nowhere' }, { code: 'NLD', name: 'Netherlands' }, { code: 1 }]), []);
});

test('an unrecognised payload yields nothing instead of throwing', () => {
  for (const junk of [null, undefined, 42, 'text', { nonsense: true }, []]) {
    assert.deepEqual(parseRegions(junk), []);
  }
});

test('entries are sorted by label so the dropdown reads alphabetically', () => {
  const out = parseRegions([{ code: 'US', name: 'United States' }, { code: 'AT', name: 'Austria' }]);
  assert.deepEqual(out.map((c) => c.label), ['Austria', 'United States']);
});

test('the live list is used when it can be reached', async () => {
  const fetchImpl = async () => ({ ok: true, json: async () => [{ country_code: 'NL', country_name: 'Netherlands' }] });
  const { countries, source } = await fetchRegions({ fetchImpl });
  assert.equal(source, 'eufy');
  assert.deepEqual(countries, [{ id: 'NL', label: 'Netherlands' }]);
});

test('an unreachable list falls back instead of blocking pairing', async () => {
  for (const fetchImpl of [
    async () => { throw new Error('network down'); },
    async () => ({ ok: false, status: 503 }),
    async () => ({ ok: true, json: async () => ({ nonsense: true }) }),
    async () => ({ ok: true, json: async () => { throw new Error('bad json'); } }),
  ]) {
    const { countries, source } = await fetchRegions({ fetchImpl });
    assert.equal(source, 'fallback');
    assert.ok(countries.length > 0, 'the dropdown must never be empty');
  }
});

test('the fallback list is alphabetical and well-formed', async () => {
  const { countries } = await fetchRegions({ fetchImpl: async () => { throw new Error('offline'); } });
  const labels = countries.map((c) => c.label);
  assert.deepEqual(labels, [...labels].sort((a, b) => a.localeCompare(b)));
  for (const c of countries) assert.match(c.id, /^[A-Z]{2}$/);
});

test('the fallback list is eufy’s own, captured whole', () => {
  // 216 entries as published. If this changes, the snapshot was hand-edited rather than regenerated.
  assert.equal(FALLBACK_COUNTRIES.length, 216);
  const ids = new Set(FALLBACK_COUNTRIES.map((c) => c.id));
  for (const id of ['NL', 'US', 'GB', 'DE', 'AU', 'JP']) assert.ok(ids.has(id), `missing ${id}`);
});

test('the snapshot reproduces eufy’s values, oddities included', () => {
  // eufy files Palestine under BL, which is really Saint Barthélemy. It is what their cloud accepts,
  // so "fixing" it here would be the bug — this test exists to stop someone tidying it up.
  const byId = Object.fromEntries(FALLBACK_COUNTRIES.map((c) => [c.id, c.label]));
  assert.equal(byId.BL, 'Palestine');
  assert.equal(byId.CZ, 'Czech', 'eufy calls it "Czech", not "Czechia"');
  assert.equal(byId.MK, 'Macedonia');
});

test('every snapshot entry is well-formed and unique', () => {
  const ids = FALLBACK_COUNTRIES.map((c) => c.id);
  assert.equal(new Set(ids).size, ids.length, 'duplicate country codes');
  for (const c of FALLBACK_COUNTRIES) {
    assert.match(c.id, /^[A-Z]{2}$/);
    assert.ok(c.label && typeof c.label === 'string');
  }
});

test('anything unusable normalises to the SDK’s own default', () => {
  assert.equal(normaliseCountry('nl'), 'NL');
  for (const junk of [undefined, null, '', 'NLD', 42, {}]) assert.equal(normaliseCountry(junk), FALLBACK_COUNTRY);
  assert.ok(isCountryCode('NL') && !isCountryCode('NLD'));
});
