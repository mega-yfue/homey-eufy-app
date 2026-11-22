import { test } from 'vitest';
import assert from 'node:assert/strict';
import { reportedScalars } from '../lib/reported-scalars.js';

test('a record is reduced to its short numbers and booleans, in id order', () => {
  const raw = {
    params: [
      { param_type: 30, param_value: 'true' },
      { param_type: 10, param_value: '0' },
      { param_type: 20, param_value: '-58' },
    ],
  };
  assert.equal(reportedScalars(raw), '10=0 20=-58 30=true');
  assert.equal(reportedScalars({ params: { 40: '1', 10: 0 } }), '10=0 40=1');
});

test('anything that could name a person, a place or a secret is left out', () => {
  const raw = {
    params: [
      { param_type: 1, param_value: 'rtsp://user:secret@192.0.2.1/live0' },
      { param_type: 2, param_value: '{"switch":0}' },
      { param_type: 3, param_value: 'Front door' },
      { param_type: 4, param_value: '1795222745838' },
      { param_type: 5, param_value: '' },
      { param_type: 6, param_value: { nested: 1 } },
      { param_type: 7, param_value: '1' },
    ],
  };
  assert.equal(reportedScalars(raw), '7=1');
  assert.equal(reportedScalars(undefined), '');
});
