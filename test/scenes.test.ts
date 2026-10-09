import { test } from 'vitest';
import assert from 'node:assert/strict';
import type { VacuumScene } from '@mega-yfue/eufy-sdk';
import { sceneChoices, sceneLabel, sceneQuery } from '../lib/scenes.js';

/** One scene as the robot reports it, with the fields a picker reads spelled out. */
const scene = (over: Partial<VacuumScene> & { id: number }): VacuumScene =>
  ({
    name: undefined,
    valid: true,
    invalidReason: 'none',
    mapId: 3,
    estimatedRuntime: undefined,
    order: 1,
    type: 'custom',
    ...over,
  }) as VacuumScene;

test('a scene is offered under the name its owner gave it', () => {
  const rows = sceneChoices([scene({ id: 7, name: 'Kitchen after dinner' })], '');
  assert.deepEqual(rows, [{ id: 7, name: 'Kitchen after dinner' }]);
});

test("a built-in scene sends no name and is labelled by what it is", () => {
  // The vendor's four carry `type` and nothing else. Without a label they would be offered as bare
  // ids, which is a picker a person cannot use.
  assert.equal(sceneLabel(scene({ id: 1, type: 'wholeHouseDaily' })), 'Whole house — daily');
  assert.equal(sceneLabel(scene({ id: 2, type: 'wholeHouseDeep' })), 'Whole house — deep');
  assert.equal(sceneLabel(scene({ id: 3, type: 'afterDinner' })), 'After dinner');
  assert.equal(sceneLabel(scene({ id: 4, type: 'petArea' })), 'Pet area');
});

test('a scene with neither a name nor a known type falls back to its id', () => {
  // A nameless CUSTOM scene, and a type this app has not been taught. Both stay pickable, because the
  // id is what the SDK verb takes and a blank row is not selectable at all.
  assert.equal(sceneLabel(scene({ id: 9, type: 'custom' })), 'Scene 9');
  assert.equal(sceneLabel(scene({ id: 11, type: 'somethingNew' as VacuumScene['type'] })), 'Scene 11');
});

test('a name that is only whitespace is treated as no name', () => {
  assert.equal(sceneLabel(scene({ id: 5, name: '   ', type: 'petArea' })), 'Pet area');
});

test('a scene the robot cannot run is not offered', () => {
  // The robot keeps a scene whose map was deleted and reports it unusable. Offering it would build a
  // Flow that fails every time it fires, with nothing pointing at the scene as the reason.
  const rows = sceneChoices(
    [
      scene({ id: 1, name: 'Upstairs', valid: false, invalidReason: 'mapMissing' }),
      scene({ id: 2, name: 'Downstairs' }),
    ],
    '',
  );
  assert.deepEqual(rows, [{ id: 2, name: 'Downstairs' }]);
});

test('typing filters by name and by id', () => {
  const scenes = [scene({ id: 12, name: 'Hallway' }), scene({ id: 34, name: 'Bedroom' })];
  assert.deepEqual(sceneChoices(scenes, 'bed'), [{ id: 34, name: 'Bedroom' }]);
  assert.deepEqual(sceneChoices(scenes, 'HALL'), [{ id: 12, name: 'Hallway' }], 'matching is case-insensitive');
  // The id is searchable because a built-in scene may be shown as one.
  assert.deepEqual(sceneChoices(scenes, '34'), [{ id: 34, name: 'Bedroom' }]);
  assert.deepEqual(sceneChoices(scenes, '  '), scenes.map((s) => ({ id: s.id, name: s.name! })), 'blank shows all');
});

test('a robot that has not reported its scenes offers nothing rather than failing', () => {
  // `scenes()` is absent until the robot's first scene report arrives, and the SDK answers `undefined`
  // for it. An empty picker is the honest answer; a thrown listener shows the user an error instead.
  assert.deepEqual(sceneChoices(undefined, ''), []);
  assert.deepEqual(sceneChoices([], 'anything'), []);
});

test('the offered list is bounded', () => {
  const many = Array.from({ length: 120 }, (_, i) => scene({ id: i + 1, name: `Scene ${i + 1}` }));
  assert.equal(sceneChoices(many, '').length, 50, "Homey's list is bounded and a long one is slow to read");
});

test('a scene-list query is a length-prefixed SceneRequest carrying only its seq', () => {
  assert.deepEqual([...Buffer.from(sceneQuery(7), 'base64')], [0x02, 0x10, 0x07]);
  assert.deepEqual([...Buffer.from(sceneQuery(300), 'base64')], [0x03, 0x10, 0xac, 0x02], 'a seq past 127 is a varint');
});
