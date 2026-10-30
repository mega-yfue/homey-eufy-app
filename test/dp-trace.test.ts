import { test } from 'vitest';
import assert from 'node:assert/strict';
import { describeDpChanges, reportedDps } from '../lib/dp-trace.js';

test('the data points of a report are read from payload.data, payload as an object or a JSON string', () => {
  const asString = reportedDps({ payload: JSON.stringify({ account_id: 'x', data: { '152': 'CAE=', '163': 80 } }) });
  assert.deepEqual([...(asString ?? [])], [
    ['152', 'CAE='],
    ['163', '80'],
  ]);
  const flat = reportedDps({ payload: { device_sn: 'T2000P0000000000', '5': 'auto', on: true } });
  assert.deepEqual([...(flat ?? [])], [['5', 'auto']]);
  assert.equal(reportedDps({ payload: { device_sn: 'T2000P0000000000' } }), undefined);
  assert.equal(reportedDps({ payload: 'not json' }), undefined);
});

test('only a data point that changed is stated, and the network one by length only', () => {
  const last = new Map<string, string>();
  const first = new Map([
    ['152', 'CAE='],
    ['169', 'wifi bytes'],
    ['180', 'x'.repeat(400)],
  ]);
  assert.equal(describeDpChanges(first, last), '[dp] reported 152="CAE=", 169=<10 chars>, 180=<400 chars>');
  assert.equal(describeDpChanges(first, last), undefined, 'a repeat says nothing');
  assert.equal(describeDpChanges(new Map([['152', 'CAI=']]), last), '[dp] reported 152="CAI="');
});
