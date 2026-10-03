import { test } from 'vitest';
import assert from 'node:assert/strict';
import type { QuickResponse } from '@mega-yfue/eufy-sdk';
import { quickResponseChoices, quickResponseLabel } from '../lib/quick-responses.js';

/** One quick response as the doorbell reports it. */
const response = (over: Partial<QuickResponse> & { voiceId: number }): QuickResponse => ({
  name: '',
  path: '/system/snd//QuickReply_1.snd',
  custom: false,
  ...over,
});

test('a response is offered under the name the doorbell reports, recorded ones included', () => {
  const rows = quickResponseChoices(
    [
      response({ voiceId: 1, name: 'Please leave it at the door' }),
      response({ voiceId: 100, name: 'Back in five', path: '/user/quick_respone_diy//QuickReply_5.aac', custom: true }),
    ],
    '',
  );
  assert.deepEqual(rows, [
    { id: 1, name: 'Please leave it at the door' },
    { id: 100, name: 'Back in five' },
  ]);
});

test('an unnamed response falls back to its voice id', () => {
  assert.equal(quickResponseLabel(response({ voiceId: 3, name: '  ' })), 'Response 3');
});

test('a response with no usable voice id is not offered', () => {
  assert.deepEqual(quickResponseChoices([response({ voiceId: Number.NaN, name: 'Broken' })], ''), []);
});

test('what the user types narrows the list by name or id, case-insensitively', () => {
  const list = [response({ voiceId: 1, name: 'Leave it at the door' }), response({ voiceId: 102, name: 'Coming!' })];
  assert.deepEqual(quickResponseChoices(list, 'DOOR'), [{ id: 1, name: 'Leave it at the door' }]);
  assert.deepEqual(quickResponseChoices(list, '102'), [{ id: 102, name: 'Coming!' }]);
});

test('a doorbell that did not answer offers nothing', () => {
  assert.deepEqual(quickResponseChoices(undefined, ''), []);
  assert.deepEqual(quickResponseChoices([], 'any'), []);
});
