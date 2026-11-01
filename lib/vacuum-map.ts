/**
 * A robot's map, reduced to what a dashboard draws.
 *
 * The SDK hands over the map as it holds it (`VacuumMapSnapshot`): a two-bit occupancy plane, a
 * one-byte-per-cell room plane on its OWN grid, the room list, the user's no-go areas and virtual
 * walls, the docks and the robot's pose — every position in centimetres in the device's frame. A map
 * plane is routinely several hundred cells a side, so this samples it down to at most
 * {@link MAX_MAP_SIDE} cells a side and folds the two planes into one byte per output cell, with every
 * overlay converted to that output grid. Nothing here guesses a scale: a plane without a resolution
 * draws nothing.
 *
 * The output grid keeps the device's axes — column with x, row with y, both counting up. The vendor's
 * app draws the map flipped vertically and turned by `angle`; that is a drawing choice, carried here
 * as data for the page to apply.
 *
 * Pure: no I/O, no clock.
 */

import {
  mapCellValue,
  roomAtPoint,
  roomIdAtPoint,
  type MapPoint,
  type RoomScene,
  type VacuumMapGeometry,
  type VacuumMapPlane,
  type VacuumMapSnapshot,
  type VacuumRoom,
} from '@mega-yfue/eufy-sdk';

/** The most cells the drawn map has along either side. */
export const MAX_MAP_SIDE = 240;

/** What an output cell is. A value from {@link ROOM_BASE} up is a room, by its index in `rooms`. */
export const MAP_CELL = { UNKNOWN: 0, WALL: 1, FLOOR: 2, CARPET: 3 } as const;

/** The first output-cell value that names a room: `ROOM_BASE + index`. */
export const ROOM_BASE = 4;

/** One room as the map labels it, at the middle of its cells on the drawn grid. */
export interface DrawnRoom {
  name: string;
  x: number;
  y: number;
}

/** A position on the output grid, in cells. */
export type GridPoint = [number, number];

/** The map, ready to draw. */
export interface DrawnMap {
  /** The map's name, as the user set it. */
  name: string | null;
  width: number;
  height: number;
  /**
   * Where this grid's cell `(0, 0)` sits on the uncropped output grid. The drawn map is cropped to the
   * explored area, and {@link drawRobot} answers on the uncropped grid, so a page subtracts this.
   */
  origin: GridPoint;
  /** One byte per cell, row-major, row 0 at the device's lowest y: {@link MAP_CELL} or a room. */
  cells: string;
  rooms: DrawnRoom[];
  docks: GridPoint[];
  noGoZones: GridPoint[][];
  noMopZones: GridPoint[][];
  virtualWalls: [GridPoint, GridPoint][];
  /** The clockwise turn the vendor's app draws the map with, in degrees. */
  angle: number;
}

/** The robot on the output grid: where it is, which way it faces (radians), and the room it is in. */
export interface DrawnRobot {
  x: number;
  y: number;
  heading: number;
  room: string | null;
}

/**
 * What an unnamed room is called, by its kind — the vendor's app labels one the same way, from the
 * kind and its count ("Kitchen 1").
 */
const SCENE_NAMES: Record<RoomScene, string> = {
  unknown: 'Room',
  study: 'Study',
  bedroom: 'Bedroom',
  bathroom: 'Bathroom',
  kitchen: 'Kitchen',
  livingRoom: 'Living room',
  diningRoom: 'Dining room',
  corridor: 'Hallway',
};

/**
 * Every room's label: the name the user gave it, else its kind — with its count among rooms of that
 * kind ("Bedroom 2") only where another unnamed room shares the kind, so a lone kitchen reads "Kitchen".
 */
export function roomLabels(rooms: readonly VacuumRoom[]): Map<number, string> {
  const unnamed = rooms.filter((room) => !room.name?.trim());
  const perScene = new Map<RoomScene, number>();
  for (const room of unnamed) perScene.set(room.scene, (perScene.get(room.scene) ?? 0) + 1);
  const labels = new Map<number, string>();
  for (const room of rooms) {
    const named = room.name?.trim();
    const kind = SCENE_NAMES[room.scene] ?? 'Room';
    labels.set(room.id, named || ((perScene.get(room.scene) ?? 0) > 1 ? `${kind} ${room.sceneIndex}` : kind));
  }
  return labels;
}

/** How the output grid sits on the map plane: the plane's geometry and how many cells one output cell spans. */
interface Grid {
  geometry: VacuumMapGeometry & { resolution: number };
  step: number;
}

function gridFor(plane: VacuumMapPlane): Grid | undefined {
  const { geometry } = plane;
  if (!geometry.resolution || !geometry.width || !geometry.height) return undefined;
  const step = Math.max(1, Math.ceil(Math.max(geometry.width, geometry.height) / MAX_MAP_SIDE));
  return { geometry: geometry as Grid['geometry'], step };
}

/** A world position on the output grid, in (fractional) cells. */
function toGrid(grid: Grid, point: MapPoint): GridPoint {
  const { origin, resolution } = grid.geometry;
  const round = (v: number) => Math.round(v * 10) / 10;
  return [round((point.x - origin.x) / resolution / grid.step), round((point.y - origin.y) / resolution / grid.step)];
}

/**
 * The map, drawn — or `undefined` while the snapshot holds no plane with a resolution.
 *
 * Each output cell covers a `step × step` block of the map plane. A wall anywhere in the block makes
 * the cell a wall, so a thin wall survives the reduction; otherwise floor or carpet in the block makes
 * it floor or carpet, coloured by the room under the block's floor where the room plane has one; a
 * block with nothing known is unknown.
 */
export function drawMap(snapshot: VacuumMapSnapshot): DrawnMap | undefined {
  const plane = snapshot.plane;
  const grid = plane && gridFor(plane);
  if (!plane || !grid) return undefined;
  const { width: mapW, height: mapH, origin, resolution } = grid.geometry;
  const { step } = grid;
  const width = Math.ceil(mapW / step);
  const height = Math.ceil(mapH / step);
  const out = Buffer.alloc(width * height);

  const ordered = [...(snapshot.rooms?.rooms ?? [])].sort((a, b) => a.order - b.order);
  const indexById = new Map(ordered.map((room, index) => [room.id, index]));
  const sums = ordered.map(() => ({ x: 0, y: 0, n: 0 }));
  let minCol = Infinity;
  let maxCol = -1;
  let minRow = Infinity;
  let maxRow = -1;

  for (let row = 0; row < height; row++) {
    for (let col = 0; col < width; col++) {
      let wall = false;
      let floor: number = MAP_CELL.UNKNOWN;
      let floorCell: { col: number; row: number } | undefined;
      for (let dy = 0; dy < step && !wall; dy++) {
        const r = row * step + dy;
        if (r >= mapH) break;
        for (let dx = 0; dx < step; dx++) {
          const c = col * step + dx;
          if (c >= mapW) break;
          const value = mapCellValue(plane, { col: c, row: r });
          if (value === 'obstacle') {
            wall = true;
            break;
          }
          if (value === 'free' || value === 'carpet') {
            if (floor !== MAP_CELL.CARPET) floor = value === 'carpet' ? MAP_CELL.CARPET : MAP_CELL.FLOOR;
            floorCell ??= { col: c, row: r };
          }
        }
      }
      let value: number = wall ? MAP_CELL.WALL : floor;
      if (!wall && floorCell && snapshot.outline) {
        const world = { x: origin.x + floorCell.col * resolution, y: origin.y + floorCell.row * resolution };
        const id = roomIdAtPoint(snapshot.outline, world);
        const index = id === undefined ? undefined : indexById.get(id);
        if (index !== undefined && index < 256 - ROOM_BASE) {
          value = ROOM_BASE + index;
          const sum = sums[index]!;
          sum.x += col;
          sum.y += row;
          sum.n++;
        }
      }
      out[row * width + col] = value;
      if (value !== MAP_CELL.UNKNOWN) {
        minCol = Math.min(minCol, col);
        maxCol = Math.max(maxCol, col);
        minRow = Math.min(minRow, row);
        maxRow = Math.max(maxRow, row);
      }
    }
  }
  if (maxCol < 0) return undefined;

  const crop = cropOf(width, height, minCol, maxCol, minRow, maxRow);
  const shift = (p: GridPoint): GridPoint => [p[0] - crop.col, p[1] - crop.row];
  const at = (p: MapPoint): GridPoint => shift(toGrid(grid, p));
  const labels = roomLabels(ordered);
  const rooms: DrawnRoom[] = ordered.flatMap((room, index) => {
    const sum = sums[index]!;
    if (!sum.n) return [];
    const [x, y] = shift([sum.x / sum.n, sum.y / sum.n]);
    return [{ name: labels.get(room.id) ?? '', x, y }];
  });
  const zones = snapshot.zones;
  return {
    name: plane.name ?? snapshot.description?.name ?? null,
    width: crop.width,
    height: crop.height,
    origin: [crop.col, crop.row],
    cells: cropCells(out, width, crop).toString('base64'),
    rooms,
    docks: grid.geometry.docks.map((dock) => at(dock.pose)),
    noGoZones: (zones?.noGoZones ?? []).map((quad) => quad.corners.map(at)),
    noMopZones: (zones?.noMopZones ?? []).map((quad) => quad.corners.map(at)),
    virtualWalls: (zones?.virtualWalls ?? []).map((line) => [at(line.from), at(line.to)]),
    angle: grid.geometry.angle,
  };
}

/** How many cells of unknown space are kept around the explored area. */
const CROP_MARGIN = 2;

interface Crop {
  col: number;
  row: number;
  width: number;
  height: number;
}

/** The explored area's bounding box, with {@link CROP_MARGIN} around it, clamped to the grid. */
function cropOf(width: number, height: number, minCol: number, maxCol: number, minRow: number, maxRow: number): Crop {
  const col = Math.max(0, minCol - CROP_MARGIN);
  const row = Math.max(0, minRow - CROP_MARGIN);
  return {
    col,
    row,
    width: Math.min(width, maxCol + CROP_MARGIN + 1) - col,
    height: Math.min(height, maxRow + CROP_MARGIN + 1) - row,
  };
}

function cropCells(cells: Buffer, width: number, crop: Crop): Buffer {
  const out = Buffer.alloc(crop.width * crop.height);
  for (let r = 0; r < crop.height; r++) {
    const from = (crop.row + r) * width + crop.col;
    cells.copy(out, r * crop.width, from, from + crop.width);
  }
  return out;
}

/**
 * The robot on the drawn map, or `undefined` without a pose or a plane to place it on.
 *
 * The heading is the pose's `theta`, which the device sends as radians × 100. The room is the named
 * room under the robot, or `null` where it stands in none or the room planes have not arrived.
 */
export function drawRobot(snapshot: VacuumMapSnapshot): DrawnRobot | undefined {
  const { plane, pose } = snapshot;
  const grid = plane && gridFor(plane);
  if (!grid || !pose) return undefined;
  const [x, y] = toGrid(grid, pose);
  const room = snapshot.outline && snapshot.rooms ? roomAtPoint(snapshot.outline, snapshot.rooms, pose) : undefined;
  const label = room && snapshot.rooms ? roomLabels(snapshot.rooms.rooms).get(room.id) : undefined;
  return { x, y, heading: pose.theta / 100, room: label ?? null };
}

/**
 * Take the SDK's newest snapshot into the one the app holds, and say whether the drawn map changed.
 *
 * The SDK states that how an `incremental` frame amends the one before it is not known, so one is not
 * drawn: the held snapshot keeps the last `full` plane until the next arrives, and drops it when the
 * robot switches to a different map. The drawn map changed when its plane, room plane, room list or
 * zones are not the same objects as before; a pose alone does not change it.
 */
export function holdMap(
  held: VacuumMapSnapshot | undefined,
  incoming: VacuumMapSnapshot,
): { snapshot: VacuumMapSnapshot; changed: boolean } {
  let plane = held?.plane;
  if (incoming.plane?.frame === 'full') plane = incoming.plane;
  else if (incoming.mapId !== undefined && plane?.mapId !== undefined && plane.mapId !== incoming.mapId) plane = undefined;
  const snapshot = { ...incoming, plane };
  const changed =
    !held ||
    held.plane !== snapshot.plane ||
    held.outline !== snapshot.outline ||
    held.rooms !== snapshot.rooms ||
    held.zones !== snapshot.zones;
  return { snapshot, changed };
}

/**
 * A token that changes when the drawn map would — a different map, or a new revision of any piece it
 * is drawn from. The pose is not part of it: the robot moves on every report.
 */
export function mapVersion(snapshot: VacuumMapSnapshot): string | null {
  if (!snapshot.plane) return null;
  return [
    snapshot.mapId,
    snapshot.plane.releases,
    snapshot.outline?.releases,
    snapshot.rooms?.releases,
    snapshot.zones?.releases,
  ].join(':');
}

/**
 * The last drawn map a device keeps in its store, so the widget has a map to show after an app restart
 * before the robot publishes again: the drawing, its {@link mapVersion} token and when it last changed.
 */
export interface RememberedMap {
  map: DrawnMap;
  version: string;
  changedMs: number;
}

/** A stored value as a {@link RememberedMap}, or `undefined` when it is not one. */
export function rememberedMapOf(value: unknown): RememberedMap | undefined {
  const v = value as Partial<RememberedMap> | undefined;
  const map = v?.map as Partial<DrawnMap> | undefined;
  if (typeof v?.version !== 'string' || typeof v.changedMs !== 'number') return undefined;
  if (!map || typeof map.cells !== 'string' || typeof map.width !== 'number' || typeof map.height !== 'number') return undefined;
  return v as RememberedMap;
}

/**
 * One frame off a robot's map stream, as the SDK's `mapFrame` event carries it before any decode —
 * the fields the diagnostics below read.
 */
export interface MapStreamFrame {
  channelId?: number;
  offset?: number;
  len?: number;
  clearType?: number;
  dataType?: number;
  /** The frame's bytes, base64. */
  payload?: string;
}

/**
 * A log line for one raw map-stream frame, and the key it is said once under.
 *
 * The SDK decodes only a frame whose `offset` is 0 — what `offset` counts is not known, so a non-zero
 * one is treated as a fragment and skipped without a word — and decodes only the channels it has a
 * reader for. Both are silent by design, so a robot whose frames all fail one of them shows no map and
 * says nothing. Keyed by channel and by whether the frame starts a message: the first of each kind is
 * what separates "nothing arrives" from "it arrives and is skipped", and a robot cleaning sends the same
 * kinds over and over.
 *
 * A frame that starts a message also states its top-level protobuf layout ({@link messageLayout}),
 * which says which `stream.proto` message a channel carries without trusting the channel's number.
 */
export function describeMapFrame(frame: MapStreamFrame): { key: string; line: string } {
  const start = frame.offset === 0;
  const bytes = frame.payload ? Buffer.byteLength(frame.payload, 'base64') : 0;
  return {
    key: `${String(frame.channelId)}:${start ? 'start' : 'fragment'}`,
    line:
      `[map] first frame on channel ${String(frame.channelId)}: offset ${String(frame.offset)}, ` +
      `len ${String(frame.len)}, clear ${String(frame.clearType)}, data ${String(frame.dataType)}, ${bytes} bytes` +
      (start ? `, fields ${messageLayout(frame.payload ?? '')}` : ' — a non-zero offset, which the SDK skips without decoding'),
  };
}

/** A varint at `pos`, or `undefined` when the buffer ends inside one or it runs past ten bytes. */
function readVarint(buf: Buffer, pos: number): { value: bigint; next: number } | undefined {
  let value = 0n;
  for (let i = pos, shift = 0n; i < buf.length && i < pos + 10; i++, shift += 7n) {
    value |= BigInt(buf[i]! & 0x7f) << shift;
    if (!(buf[i]! & 0x80)) return { value, next: i + 1 };
  }
  return undefined;
}

/** One top-level protobuf field: its number, and its varint value or how many bytes it holds. */
type LayoutField = { field: number; value?: bigint; bytes?: number; fixed?: 32 | 64; inner?: number[] };

/** A buffer's top-level protobuf fields, or `undefined` when the bytes are not exactly one message. */
function fieldsOf(buf: Buffer): LayoutField[] | undefined {
  const out: LayoutField[] = [];
  let pos = 0;
  while (pos < buf.length) {
    const key = readVarint(buf, pos);
    if (!key || key.value >> 3n === 0n) return undefined;
    const field = Number(key.value >> 3n);
    const wire = Number(key.value & 7n);
    pos = key.next;
    if (wire === 0) {
      const v = readVarint(buf, pos);
      if (!v) return undefined;
      out.push({ field, value: v.value });
      pos = v.next;
    } else if (wire === 2) {
      const n = readVarint(buf, pos);
      if (!n || n.next + Number(n.value) > buf.length) return undefined;
      const body = buf.subarray(n.next, n.next + Number(n.value));
      const inner = fieldsOf(body);
      out.push({ field, bytes: body.length, ...(inner?.length ? { inner: [...new Set(inner.map((f) => f.field))] } : {}) });
      pos = n.next + Number(n.value);
    } else if (wire === 1 || wire === 5) {
      const size = wire === 1 ? 8 : 4;
      if (pos + size > buf.length) return undefined;
      out.push({ field, fixed: wire === 1 ? 64 : 32 });
      pos += size;
    } else {
      return undefined;
    }
  }
  return out;
}

/**
 * The top-level protobuf layout of a map-stream frame's message: each field as `N=value` for a varint,
 * `N:len{…}` for a length-delimited run (with the field numbers inside it when it reads as a message)
 * and `N:fixed32`/`N:fixed64` otherwise. The frame is the stream's `varint(len) ++ message`; a payload
 * that is not exactly one such message says so. Only field numbers, integers and lengths are stated —
 * never the bytes of a string, a name or a pixel plane.
 */
export function messageLayout(payloadBase64: string): string {
  const buf = Buffer.from(payloadBase64, 'base64');
  const prefix = readVarint(buf, 0);
  if (!prefix || prefix.next + Number(prefix.value) !== buf.length) return 'not one length-prefixed message';
  const fields = fieldsOf(buf.subarray(prefix.next));
  if (!fields) return 'not a protobuf message';
  return (
    '{' +
    fields
      .map((f) =>
        f.value !== undefined
          ? `${f.field}=${String(f.value)}`
          : f.fixed
            ? `${f.field}:fixed${f.fixed}`
            : `${f.field}:len${String(f.bytes)}${f.inner ? `{${f.inner.join(',')}}` : ''}`,
      )
      .join(' ') +
    '}'
  );
}

/**
 * A log line for a raw message on a robot's `biz/…/res` topic, and the key it is said once under: its
 * `protocol` value, so the first message of each protocol is logged rather than only the first of all.
 *
 * The SDK reads a message as a map frame only when `payload.protocol` is 41 and `payload.data` carries
 * `channel_id`, `clear_type`, `data_type`, `offset`, `len` and `data`; anything else is dropped without
 * a word. The vendor app acts on protocol 41 (map data) and 43 (live photo) and ignores the rest, so a
 * missing field is named only for a protocol-41 message; any other protocol is stated as not a map
 * frame. Field names, the `protocol` value and numeric fields are stated; a text field is stated by its
 * length only, so no map bytes and no names reach the log.
 */
export function describeBizMessage(raw: unknown): { key: string; line: string } {
  const outer = (raw as { payload?: unknown } | null | undefined)?.payload;
  let payload: Record<string, unknown> | undefined;
  let form: string;
  if (typeof outer === 'string') {
    form = 'a JSON string';
    try {
      const parsed: unknown = JSON.parse(outer);
      payload = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
    } catch {
      form = 'a string that is not JSON';
    }
  } else if (outer && typeof outer === 'object' && !Array.isArray(outer)) {
    form = 'an object';
    payload = outer as Record<string, unknown>;
  } else {
    form = outer === undefined ? 'absent' : typeof outer;
  }
  if (!payload) return { key: `payload ${form}`, line: `[map] first biz/ message: payload ${form}` };
  const describe = (record: Record<string, unknown>): string =>
    Object.entries(record)
      .map(([key, value]) =>
        typeof value === 'number' || typeof value === 'boolean'
          ? `${key}=${String(value)}`
          : typeof value === 'string'
            ? `${key}:${value.length} chars`
            : `${key}:${value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value}`,
      )
      .join(', ');
  const protocol = String(payload.protocol);
  const data = payload.data;
  const dataFields = data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : undefined;
  const missing =
    protocol !== '41'
      ? []
      : ['channel_id', 'clear_type', 'data_type', 'offset', 'len', 'data'].filter((key) => !dataFields || !(key in dataFields));
  const verdict =
    protocol !== '41'
      ? ' — not a map frame, which is protocol 41'
      : missing.length
        ? ` — lacks ${missing.join(', ')}, so the SDK does not read it as a map frame`
        : '';
  return {
    key: `protocol ${protocol}`,
    line:
      `[map] first biz/ message with protocol ${protocol}: payload ${form} {${describe(payload)}}` +
      (dataFields ? `, data {${describe(dataFields)}}` : '') +
      verdict,
  };
}

/**
 * A text field's key that names an account, a device or a credential. Its value is stated by length
 * alone: an account id, a serial or a token is PII or a secret, and never what tells one request from
 * another.
 */
const IDENTITY_KEY = /(^|_)(sn|id|account|user|token|key|secret|name|ip|mac)($|_)/i;

/**
 * Data points whose value carries an identity under no telling key: `DeviceInfo` (DP 169) holds the
 * robot's WiFi name, IP and MAC when the robot reports it, and the user's id when the vendor app writes
 * it. Stated by length only.
 */
const IDENTITY_DPS: ReadonlySet<string> = new Set(['169']);

/** The longest text value a request line states in full. A protobuf request body fits well inside it. */
const MAX_REQUEST_TEXT = 4000;

/**
 * A log line for a raw message on one of a robot's request topics — `biz/…/req` or `cmd/…/req`, named
 * by `leg` — stated in full apart from identities.
 *
 * The broker carries requests to the robot on these topics, and acknowledgements of them. Which
 * request makes a docked robot send its map is not known: the vendor app sends one when its map is
 * opened, and the robot then publishes the whole map on `biz/…/res`. This line is how that request is
 * read off a real exchange. So unlike {@link describeBizMessage} it states VALUES, nested objects
 * included: numbers and booleans as they are, and text in full up to {@link MAX_REQUEST_TEXT} characters
 * — except under a key that names an identity ({@link IDENTITY_KEY}), which is stated by length only.
 */
export function describeRequest(raw: unknown, leg: 'biz' | 'cmd'): string {
  const outer = (raw as { payload?: unknown } | null | undefined)?.payload;
  let payload: unknown = outer;
  if (typeof outer === 'string') {
    try {
      payload = JSON.parse(outer);
    } catch {
      return `[map] ${leg}/ request: payload a string that is not JSON, ${outer.length} chars`;
    }
  }
  const state = (value: unknown, key: string): string => {
    if (value === null || typeof value === 'number' || typeof value === 'boolean') return String(value);
    if (typeof value === 'string') {
      return IDENTITY_KEY.test(key) || IDENTITY_DPS.has(key) || value.length > MAX_REQUEST_TEXT
        ? `<${value.length} chars>`
        : JSON.stringify(value);
    }
    if (Array.isArray(value)) return `[${value.map((item) => state(item, key)).join(', ')}]`;
    if (typeof value === 'object') {
      return `{${Object.entries(value as Record<string, unknown>)
        .map(([inner, v]) => `${inner}: ${state(v, inner)}`)
        .join(', ')}}`;
    }
    return typeof value;
  };
  return `[map] ${leg}/ request: ${state(payload, '')}`;
}

/** The data point the vendor app writes before a docked robot pushes its whole map — see {@link mapWatchWrite}. */
export const MAP_WATCH_DP = 153;

/** Protobuf varint bytes of a non-negative integer of any size. */
function bigVarint(n: bigint): number[] {
  const out: number[] = [];
  let v = n;
  while (v > 0x7fn) {
    out.push(Number(v & 0x7fn) | 0x80);
    v >>= 7n;
  }
  out.push(Number(v));
  return out;
}

/**
 * One of the two DP 153 writes the vendor app sends when its map is opened, as the base64 value.
 *
 * Read off the app's own traffic on `cmd/…/req`: field 1 is the time in MICROseconds, and the second
 * write adds field 2 = 1. The robot pushed its whole map on `biz/…/res` within a second of the second
 * write. The body is length-prefixed like every other robot raw DP.
 */
export function mapWatchWrite(nowMs: number, watching: boolean): string {
  const body = [0x08, ...bigVarint(BigInt(Math.floor(nowMs)) * 1000n), ...(watching ? [0x10, 0x01] : [])];
  return Buffer.from([...bigVarint(BigInt(body.length)), ...body]).toString('base64');
}

/**
 * One line saying what a map announcement carried and what the app now holds to draw.
 *
 * The announcement can carry a plane the app does not draw — an `incremental` one, or one with no
 * resolution — so both are stated: what came, and whether there is a drawable plane after it. Nothing
 * here carries a position or a name, so the line is the same while the robot moves and changes only
 * when the map's shape does.
 */
export function describeMap(incoming: VacuumMapSnapshot, held: VacuumMapSnapshot): string {
  const plane = incoming.plane;
  const came = plane
    ? `${plane.frame} plane ${plane.geometry.width}×${plane.geometry.height}` +
      (plane.geometry.resolution ? ` at ${plane.geometry.resolution} cm` : ' with no resolution')
    : 'no plane';
  const outline = incoming.outline ? `room plane ${incoming.outline.width}×${incoming.outline.height}` : 'no room plane';
  const rooms = incoming.rooms ? `${incoming.rooms.rooms.length} rooms` : 'no room list';
  const drawable = held.plane && drawMap(held) ? 'a map to draw' : 'nothing to draw yet';
  return (
    `[map] map ${String(incoming.mapId)}: ${came}, ${outline}, ${rooms}, ` +
    `${incoming.zones ? 'zones' : 'no zones'}, ${incoming.pose ? 'a position' : 'no position'} — ${drawable}`
  );
}
