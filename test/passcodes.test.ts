import { test } from 'vitest';
import assert from 'node:assert/strict';
import { driveProblem } from '../lib/drive.js';
import { passcodesAfter } from '../lib/passcodes.js';
import { presetChoices } from '../lib/ptz-presets.js';

test('an added passcode is kept by name and id, never by its code, until it is removed', () => {
  const added = passcodesAfter([], 'addPasscode', ['Guest', '13572468'], { shortUserId: '0007', passwordId: '000C' });
  assert.deepEqual(added, [{ id: '000C', name: 'Guest', shortUserId: '0007' }]);
  assert.equal(passcodesAfter(added, 'changePasscode', ['000C', '24681357'], undefined), added);
  assert.deepEqual(passcodesAfter(added, 'deleteUser', ['0007'], undefined), []);
});

test('only an occupied slot is offered as a position, numbered by its place', () => {
  const presets = [{ id: 0, raw: { enable: 1 } }, { id: 1, raw: { enable: 0 } }, { id: 2, raw: { enable: 1 } }] as never;
  const label = (n: number) => `Position ${n}`;
  assert.deepEqual(presetChoices(presets, '', label), [{ id: 0, name: 'Position 1' }, { id: 2, name: 'Position 3' }]);
  assert.deepEqual(presetChoices(presets, '3', label), [{ id: 2, name: 'Position 3' }]);
  assert.deepEqual(presetChoices(undefined, '', label), []);
});

test('a drive is a problem when it cannot be recorded on or is failing, and an empty bay is not', () => {
  const report = (driveStatus: number | undefined, health?: number) => driveProblem({ driveStatus, drive: { health } } as never);
  assert.equal(report(undefined), undefined);
  assert.equal(report(0), undefined);
  assert.equal(report(1, 0), false);
  assert.equal(report(1, 1), false);
  assert.equal(report(1, 2), true);
  assert.equal(report(5), true);
});
