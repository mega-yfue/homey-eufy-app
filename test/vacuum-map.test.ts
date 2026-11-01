import { test } from 'vitest';
import assert from 'node:assert/strict';
import type { VacuumMapSnapshot, VacuumRoom } from '@mega-yfue/eufy-sdk';
import {
  MAP_CELL,
  MAX_MAP_SIDE,
  ROOM_BASE,
  describeBizMessage,
  describeRequest,
  describeMap,
  describeMapFrame,
  drawMap,
  drawRobot,
  holdMap,
  mapWatchWrite,
  mapVersion,
  messageLayout,
  rememberedMapOf,
  roomLabels,
} from '../lib/vacuum-map.js';

/** Two-bit cell values, as `MAP_CELL_VALUES` indexes them. */
const UNKNOWN = 0;
const OBSTACLE = 1;
const FREE = 2;
const CARPET = 3;

/** Pack a row-major grid of two-bit values the way the SDK's plane is packed: four per byte, low bits first. */
function pack(values: number[]): Buffer {
  const out = Buffer.alloc(Math.ceil(values.length / 4));
  values.forEach((v, i) => (out[i >> 2]! |= v << ((i & 3) * 2)));
  return out;
}

function room(id: number, over: Partial<VacuumRoom> = {}): VacuumRoom {
  return {
    id,
    name: undefined,
    scene: 'unknown',
    sceneIndex: 1,
    floor: 'unknown',
    order: id,
    settings: { cleanType: undefined, suction: undefined, mopLevel: undefined, cleanExtent: undefined, cleanTimes: undefined },
    ...over,
  } as VacuumRoom;
}

/**
 * A 12×8 map, 5 cm cells, origin (-30, -20): a ring of unknown, then a wall, then floor split into
 * room 1 (left) and room 2 (right), with one carpet cell in room 2.
 */
function snapshot(over: Partial<VacuumMapSnapshot> = {}): VacuumMapSnapshot {
  const W = 12;
  const H = 8;
  const values: number[] = [];
  const rooms: number[] = [];
  for (let r = 0; r < H; r++) {
    for (let c = 0; c < W; c++) {
      const edge = r === 0 || c === 0 || r === H - 1 || c === W - 1;
      const wall = !edge && (r === 1 || c === 1 || r === H - 2 || c === W - 2);
      values.push(edge ? UNKNOWN : wall ? OBSTACLE : r === 3 && c === 8 ? CARPET : FREE);
      rooms.push(edge || wall ? 0 : (c < 6 ? 1 : 2) << 2);
    }
  }
  return {
    mapId: 3,
    plane: {
      frame: 'full',
      mapId: 3,
      name: 'Ground floor',
      releases: 7,
      index: 0,
      geometry: {
        width: W,
        height: H,
        resolution: 5,
        origin: { x: -30, y: -20 },
        angle: 90,
        quality: 'effective',
        docks: [{ kind: 'station', pose: { x: -15, y: -10, theta: 0 } }],
      },
      cells: pack(values),
    },
    outline: { mapId: 3, releases: 7, width: W, height: H, resolution: 5, origin: { x: -30, y: -20 }, cells: Buffer.from(rooms) },
    rooms: { mapId: 3, releases: 7, customEnabled: false, smartMode: false, rooms: [room(1, { name: 'Lounge' }), room(2, { scene: 'kitchen' })] },
    zones: {
      mapId: 3,
      releases: 2,
      virtualWalls: [{ from: { x: -20, y: -10 }, to: { x: -20, y: 5 } }],
      noGoZones: [{ corners: [{ x: 0, y: 0 }, { x: 5, y: 0 }, { x: 5, y: 5 }, { x: 0, y: 5 }] }],
      noMopZones: [],
    },
    description: undefined,
    pose: { x: 10, y: 0, theta: 157 },
    ...over,
  } as VacuumMapSnapshot;
}

test('the map is cropped to what was explored, with walls, floor, carpet and rooms per cell', () => {
  const map = drawMap(snapshot())!;
  // The ring of unknown is inside the margin, so the whole 12×8 grid is kept.
  assert.deepEqual([map.width, map.height, map.origin], [12, 8, [0, 0]]);
  const cells = Buffer.from(map.cells, 'base64');
  const at = (c: number, r: number) => cells[r * map.width + c];
  assert.equal(at(0, 0), MAP_CELL.UNKNOWN);
  assert.equal(at(1, 1), MAP_CELL.WALL);
  assert.equal(at(3, 3), ROOM_BASE + 0, 'room 1 is the first room by order');
  assert.equal(at(9, 4), ROOM_BASE + 1);
  assert.equal(map.name, 'Ground floor');
  assert.equal(map.angle, 90);
});

test('rooms are labelled at the middle of their cells, and overlays land on the grid', () => {
  const map = drawMap(snapshot())!;
  assert.deepEqual(map.rooms.map((r) => r.name), ['Lounge', 'Kitchen']);
  const lounge = map.rooms[0]!;
  assert.ok(lounge.x > 2 && lounge.x < 5.5 && lounge.y > 2 && lounge.y < 5, `lounge at ${lounge.x},${lounge.y}`);
  // World (x, y) → ((x + 30) / 5, (y + 20) / 5).
  assert.deepEqual(map.docks, [[3, 2]]);
  assert.deepEqual(map.virtualWalls, [[[2, 2], [2, 5]]]);
  assert.deepEqual(map.noGoZones[0], [[6, 4], [7, 4], [7, 5], [6, 5]]);
});

test('the robot is placed on the uncropped grid with its heading and the room it is in', () => {
  assert.deepEqual(drawRobot(snapshot()), { x: 8, y: 4, heading: 1.57, room: 'Kitchen' });
  assert.equal(drawRobot(snapshot({ pose: undefined })), undefined);
  assert.equal(drawRobot(snapshot({ rooms: undefined }))?.room, null);
});

test('a large plane is reduced to at most the drawn side, keeping a wall that falls in a block', () => {
  const W = 1000;
  const H = 500;
  const values = new Array(W * H).fill(FREE);
  values[250 * W + 500] = OBSTACLE;
  const base = snapshot();
  const big = snapshot({
    plane: { ...base.plane!, geometry: { ...base.plane!.geometry, width: W, height: H }, cells: pack(values) },
    outline: undefined,
  });
  const map = drawMap(big)!;
  assert.ok(map.width <= MAX_MAP_SIDE && map.height <= MAX_MAP_SIDE, `${map.width}×${map.height}`);
  const cells = Buffer.from(map.cells, 'base64');
  assert.equal(cells.filter((v) => v === MAP_CELL.WALL).length, 1);
});

test('nothing is drawn without a plane, a resolution or anything explored', () => {
  assert.equal(drawMap(snapshot({ plane: undefined })), undefined);
  const base = snapshot();
  assert.equal(drawMap(snapshot({ plane: { ...base.plane!, geometry: { ...base.plane!.geometry, resolution: undefined } } })), undefined);
  assert.equal(drawMap(snapshot({ plane: { ...base.plane!, cells: Buffer.alloc(base.plane!.cells.length) } })), undefined);
});

test('an unnamed room carries its count only when another of its kind is unnamed too', () => {
  const labels = roomLabels([
    room(1, { scene: 'bedroom', sceneIndex: 1 }),
    room(2, { scene: 'bedroom', sceneIndex: 2 }),
    room(3, { scene: 'kitchen' }),
    room(4, { name: ' Study nook ', scene: 'study' }),
  ]);
  assert.deepEqual([...labels.values()], ['Bedroom 1', 'Bedroom 2', 'Kitchen', 'Study nook']);
});

test('the version moves with the map, not with the robot', () => {
  const a = mapVersion(snapshot());
  assert.equal(mapVersion(snapshot({ pose: { x: 0, y: 0, theta: 0 } })), a);
  const base = snapshot();
  assert.notEqual(mapVersion(snapshot({ zones: { ...base.zones!, releases: 3 } })), a);
  assert.equal(mapVersion(snapshot({ plane: undefined })), null);
});

test('an incremental plane is not drawn: the last whole one stays until the next', () => {
  const first = snapshot();
  const { snapshot: held, changed } = holdMap(undefined, first);
  assert.equal(changed, true);
  assert.equal(held.plane, first.plane);

  const partial = snapshot({ plane: { ...first.plane!, frame: 'incremental' }, outline: first.outline, rooms: first.rooms, zones: first.zones });
  const after = holdMap(held, partial);
  assert.equal(after.snapshot.plane, first.plane);
  assert.equal(after.changed, false);
});

test('a pose alone does not change the drawn map, and another map drops the old plane', () => {
  const first = snapshot();
  const { snapshot: held } = holdMap(undefined, first);
  const moved = holdMap(held, { ...held, pose: { x: 0, y: 0, theta: 0 } });
  assert.equal(moved.changed, false);
  assert.deepEqual(moved.snapshot.pose, { x: 0, y: 0, theta: 0 });

  const switched = holdMap(held, { ...held, mapId: 9, plane: undefined, outline: undefined, rooms: undefined, zones: undefined });
  assert.equal(switched.snapshot.plane, undefined);
  assert.equal(switched.changed, true);
});

test('a raw frame is described once per channel and kind, and a skipped fragment says it is skipped', () => {
  const start = describeMapFrame({ channelId: 6, offset: 0, len: 40, clearType: 0, dataType: 1, payload: Buffer.alloc(30).toString('base64') });
  assert.equal(start.key, '6:start');
  assert.equal(start.line, '[map] first frame on channel 6: offset 0, len 40, clear 0, data 1, 30 bytes, fields not one length-prefixed message');
  const fragment = describeMapFrame({ channelId: 6, offset: 512, len: 40, clearType: 0, dataType: 1, payload: '' });
  assert.equal(fragment.key, '6:fragment');
  assert.match(fragment.line, /offset 512.*0 bytes — a non-zero offset, which the SDK skips without decoding$/);
});

test('a map line says what came and whether there is anything to draw, and ignores where the robot is', () => {
  const full = snapshot();
  const { snapshot: held } = holdMap(undefined, full);
  assert.equal(
    describeMap(full, held),
    '[map] map 3: full plane 12×8 at 5 cm, room plane 12×8, 2 rooms, zones, a position — a map to draw',
  );
  assert.equal(describeMap({ ...full, pose: { x: 0, y: 0, theta: 0 } }, held), describeMap(full, held));

  const partial = snapshot({ plane: { ...full.plane!, frame: 'incremental' }, outline: undefined, rooms: undefined, zones: undefined, pose: undefined });
  const { snapshot: none } = holdMap(undefined, partial);
  assert.equal(
    describeMap(partial, none),
    '[map] map 3: incremental plane 12×8 at 5 cm, no room plane, no room list, no zones, no position — nothing to draw yet',
  );
});

test('a kept map is read back only when it has the shape that was written', () => {
  const map = { name: null, width: 2, height: 1, origin: [0, 0], cells: 'AgI=', rooms: [], docks: [], noGoZones: [], noMopZones: [], virtualWalls: [], angle: 0 };
  const kept = { map, version: '6:3:::', changedMs: 42 };
  assert.deepEqual(rememberedMapOf(kept), kept);
  assert.equal(rememberedMapOf(undefined), undefined);
  assert.equal(rememberedMapOf({ ...kept, version: 6 }), undefined);
  assert.equal(rememberedMapOf({ ...kept, map: { ...map, cells: undefined } }), undefined);
});

test('a biz/ message is described by field names, numbers and text lengths, never its bytes, keyed by protocol', () => {
  const frame = { protocol: 41, data: { channel_id: 9, clear_type: 0, data_type: 1, offset: 0, len: 3, data: '0a0b0c' } };
  assert.deepEqual(describeBizMessage({ payload: JSON.stringify(frame) }), {
    key: 'protocol 41',
    line: '[map] first biz/ message with protocol 41: payload a JSON string {protocol=41, data:object}, data {channel_id=9, clear_type=0, data_type=1, offset=0, len=3, data:6 chars}',
  });
  assert.equal(
    describeBizMessage({ payload: { protocol: 41, data: { channel_id: 9, data: 'abcd' } } }).line,
    '[map] first biz/ message with protocol 41: payload an object {protocol=41, data:object}, data {channel_id=9, data:4 chars} — lacks clear_type, data_type, offset, len, so the SDK does not read it as a map frame',
  );
  // Another protocol is not a map frame at all, so no field is reported missing from it.
  assert.deepEqual(describeBizMessage({ payload: { protocol: 44, data: { product_sn: 'T2000', source: 'device' } } }), {
    key: 'protocol 44',
    line: '[map] first biz/ message with protocol 44: payload an object {protocol=44, data:object}, data {product_sn:5 chars, source:6 chars} — not a map frame, which is protocol 41',
  });
  assert.equal(describeBizMessage({ payload: 'not json' }).line, '[map] first biz/ message: payload a string that is not JSON');
  assert.equal(describeBizMessage({}).key, 'payload absent');
});

test('a map frame states its protobuf layout by field number, integer and length, never its bytes', () => {
  // RoomOutline-shaped: map_id 7, releases 2, width 154, height 90, origin {x, y}, pixels (8 bytes), pixel_size 13860.
  const origin = [0x08, 0x05, 0x10, 0x03];
  const body = [0x08, 0x07, 0x10, 0x02, 0x18, 0x9a, 0x01, 0x20, 0x5a, 0x32, origin.length, ...origin, 0x3a, 0x08, 0, 1, 2, 3, 4, 5, 6, 7, 0x40, 0xa4, 0x6c];
  const payload = Buffer.from([body.length, ...body]).toString('base64');
  // The pixels' eight bytes happen to read as no message, so they show as a length alone.
  assert.equal(messageLayout(payload), '{1=7 2=2 3=154 4=90 6:len4{1,2} 7:len8 8=13860}');
  assert.equal(messageLayout(Buffer.from([5, 0x08, 0x01]).toString('base64')), 'not one length-prefixed message');
  assert.equal(messageLayout(Buffer.from([2, 0x07, 0x00]).toString('base64')), 'not a protobuf message');
});

test('a biz/ request is stated with its values, and identities by length only', () => {
  const line = describeRequest(
    {
      payload: JSON.stringify({
        protocol: 40,
        t: 1700000000000,
        account_id: '0000000000000000000000000000000000000000',
        device_sn: 'T2000P0000000000',
        app_name: 'eufy_home',
        data: { channel_ids: [2, 4, 5], data: '0a0208', token: 'secret' },
      }),
    },
    'biz',
  );
  assert.equal(
    line,
    '[map] biz/ request: {protocol: 40, t: 1700000000000, account_id: <40 chars>, device_sn: <16 chars>, ' +
      'app_name: <9 chars>, data: {channel_ids: [2, 4, 5], data: "0a0208", token: <6 chars>}}',
  );
});

test('a DeviceInfo write is stated by length only, as it carries the user id under a bare number', () => {
  assert.equal(
    describeRequest({ payload: { protocol: 2, data: { '169': 'abcd', '152': 'CAE=' } } }, 'cmd'),
    '[map] cmd/ request: {protocol: 2, data: {152: "CAE=", 169: <4 chars>}}',
  );
});

test('a biz/ request that is not JSON is stated by its length', () => {
  assert.equal(describeRequest({ payload: 'nope' }, 'biz'), '[map] biz/ request: payload a string that is not JSON, 4 chars');
  assert.equal(describeRequest({ payload: { data: 'x'.repeat(5000) } }, 'cmd'), '[map] cmd/ request: {data: <5000 chars>}');
});

test('the map-watch writes are the bytes the vendor app sends', () => {
  // The app's own two DP 153 writes, as captured: the time in microseconds, then the same with field 2 = 1.
  assert.equal(mapWatchWrite(1793563243449, false), 'CQiolYjgx+eXAw==');
  assert.equal(mapWatchWrite(1793563245024, true), 'CwiApujgx+eXAxAB');
});
