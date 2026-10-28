import { test } from 'vitest';
import assert from 'node:assert/strict';
import type { VacuumRoom, VacuumRoomParams } from '@mega-yfue/eufy-sdk';
import { filterRoomChoices, rememberedRoomsOf, roomChoicesOf, roomCleanOf } from '../lib/rooms.js';

/** One room as the robot reports it, with the fields the picker reads spelled out. */
const room = (over: Partial<VacuumRoom> & { id: number; order: number }): VacuumRoom =>
  ({
    name: undefined,
    scene: 'unknown',
    sceneIndex: 1,
    floor: 'unknown',
    settings: {},
    ...over,
  }) as VacuumRoom;

/** A room list for a map. */
const params = (rooms: VacuumRoom[], mapId: number | undefined): VacuumRoomParams =>
  ({
    mapId,
    releases: 1,
    customEnabled: false,
    smartMode: false,
    rooms,
  }) as VacuumRoomParams;

test("rooms are offered in the app's order, under the labels the drawn map shows, with their map", () => {
  const rows = roomChoicesOf(
    params(
      [
        room({ id: 5, order: 2, scene: 'kitchen' }),
        room({ id: 2, order: 1, name: 'Study' }),
        room({ id: 7, order: 3, scene: 'bedroom', sceneIndex: 1 }),
        room({ id: 8, order: 4, scene: 'bedroom', sceneIndex: 2 }),
      ],
      3,
    ),
  );
  assert.deepEqual(rows, [
    { id: 2, name: 'Study', mapId: 3 },
    { id: 5, name: 'Kitchen', mapId: 3 },
    { id: 7, name: 'Bedroom 1', mapId: 3 },
    { id: 8, name: 'Bedroom 2', mapId: 3 },
  ]);
});

test('a room list that names no map offers nothing', () => {
  // `cleanRooms` needs the map; a row without one could only be sent against a guessed floor.
  assert.deepEqual(roomChoicesOf(params([room({ id: 1, order: 1 })], undefined)), []);
  assert.deepEqual(roomChoicesOf(undefined), []);
});

test('the picker filters by what has been typed', () => {
  const rows = [
    { id: 2, name: 'Study', mapId: 3 },
    { id: 5, name: 'Kitchen', mapId: 3 },
  ];
  assert.deepEqual(filterRoomChoices(rows, 'kit'), [{ id: 5, name: 'Kitchen', mapId: 3 }]);
  assert.deepEqual(filterRoomChoices(rows, '  '), rows);
});

test('a remembered list is read back only when every row is a room row', () => {
  const rows = [{ id: 2, name: 'Study', mapId: 3 }];
  assert.deepEqual(rememberedRoomsOf(rows), rows);
  assert.equal(rememberedRoomsOf([{ id: 2, name: 'Study' }]), undefined);
  assert.equal(rememberedRoomsOf(null), undefined);
});

test('the picked rows become one clean of their map, in the order picked, each room once', () => {
  const kitchen = { id: 5, name: 'Kitchen', mapId: 3 };
  const study = { id: 2, name: 'Study', mapId: 3 };
  // Homey hands an unfilled optional slot over as undefined or an empty string.
  assert.deepEqual(roomCleanOf([kitchen, undefined, study]), {
    mapId: 3,
    rooms: [{ id: 5 }, { id: 2 }],
  });
  assert.deepEqual(roomCleanOf([kitchen, '', kitchen]), {
    mapId: 3,
    rooms: [{ id: 5 }],
  });
});

test('no room picked, or rooms from two maps, is refused rather than sent', () => {
  assert.equal(roomCleanOf([undefined, undefined, undefined]), 'none');
  assert.equal(
    roomCleanOf([
      { id: 5, name: 'Kitchen', mapId: 3 },
      { id: 1, name: 'Hall', mapId: 4 },
    ]),
    'mixedMaps',
  );
});
