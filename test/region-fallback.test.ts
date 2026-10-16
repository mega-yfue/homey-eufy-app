import { test } from 'vitest';
import assert from 'node:assert/strict';
import { FALLBACK_REGIONS } from '../lib/region-fallback.js';
import { FALLBACK_COUNTRY, isCountryCode, parseRegions } from '../lib/region.js';

test('the snapshot is never empty — pairing needs something to pick', () => {
  assert.ok(FALLBACK_REGIONS.length > 0);
});

test('the SDK’s own default country is in the snapshot', () => {
  assert.ok(FALLBACK_REGIONS.some((c) => c.id === FALLBACK_COUNTRY));
});

test('every id is a two-letter upper-case code the app is willing to send', () => {
  for (const { id } of FALLBACK_REGIONS) {
    assert.ok(isCountryCode(id), id);
    assert.equal(id, id.toUpperCase());
  }
});

test('ids are unique and every entry has a label', () => {
  const ids = FALLBACK_REGIONS.map((c) => c.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const { id, label } of FALLBACK_REGIONS) assert.ok(label.trim(), `${id} has no label`);
});

test('the snapshot is exactly what parseRegions makes of it — what sync:regions would write', () => {
  const asVendorFile = { data: FALLBACK_REGIONS.map(({ id, label }) => ({ name: label, code: id })) };
  assert.deepEqual(parseRegions(asVendorFile), [...FALLBACK_REGIONS]);
});

test('eufy’s own oddities are kept verbatim, not corrected', () => {
  // eufy lists Palestine under BL; that is the code its cloud accepts.
  assert.deepEqual(
    FALLBACK_REGIONS.find((c) => c.id === 'BL'),
    { id: 'BL', label: 'Palestine' },
  );
});
