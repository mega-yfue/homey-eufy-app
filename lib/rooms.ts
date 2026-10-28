/**
 * Turning a robot's room list into rows a Flow autocomplete can offer, and the picked rows back into
 * the room-select clean the SDK sends.
 *
 * Pure, like `lib/scenes.ts`: the room list arrives on the robot's map stream and the SDK hands it over
 * with the map (`VacuumMapSnapshot.rooms`), so the only work here is what to call each room and how to
 * turn what a Flow stored back into a `cleanRooms(mapId, rooms)` call.
 */

import type { VacuumRoomParams, VacuumRoomTarget, VacuumScene } from '@mega-yfue/eufy-sdk';
import { roomLabels } from './vacuum-map.js';

/**
 * One row of a Homey autocomplete: the room's id, what the user reads, and the map the id belongs to.
 *
 * Homey stores the WHOLE chosen row in the Flow, so the map travels with the room. That is the point:
 * room ids are per map, and a room picked on one floor must be sent against that floor's map.
 */
export interface RoomChoice {
  id: number;
  name: string;
  mapId: number;
}

/** How many rows Homey is offered at once — the same bound as the scene picker. */
const MAX_CHOICES = 50;

/**
 * Every room on the map, in the order the vendor's app lists them, labelled as the drawn map labels
 * them.
 *
 * The map is the one the room list names, else `fallbackMapId` — a map id the robot reported elsewhere
 * for the map it holds. With neither, nothing is offered: `cleanRooms` needs the map, and guessing one
 * would send these ids against whichever floor the guess landed on.
 */
export function roomChoicesOf(params: VacuumRoomParams | undefined, fallbackMapId?: number): RoomChoice[] {
  const mapId = params?.mapId ?? fallbackMapId;
  if (!params || mapId === undefined) return [];
  const labels = roomLabels(params.rooms);
  return [...params.rooms]
    .sort((a, b) => a.order - b.order)
    .map((room) => ({
      id: room.id,
      name: labels.get(room.id) ?? `Room ${room.id}`,
      mapId,
    }));
}

/**
 * The one map the robot's usable scenes name, or `undefined` when they name none or more than one.
 *
 * A scene's `mapId` is the map its rooms belong to, as the robot reports it on its scene list, so a
 * robot whose scenes all name one map holds that map.
 */
export function sceneMapIdOf(scenes: readonly VacuumScene[] | undefined): number | undefined {
  const ids = new Set((scenes ?? []).filter((scene) => scene.valid).flatMap((scene) => (scene.mapId === undefined ? [] : [scene.mapId])));
  return ids.size === 1 ? [...ids][0] : undefined;
}

/** The rows matching what the user has typed, by name or id. */
export function filterRoomChoices(rows: readonly RoomChoice[], query: string): RoomChoice[] {
  const q = query.trim().toLowerCase();
  return rows
    .filter((row) => !q || row.name.toLowerCase().includes(q) || String(row.id).includes(q))
    .slice(0, MAX_CHOICES);
}

/** A room list as the device store keeps it, or `undefined` for anything that is not one. */
export function rememberedRoomsOf(stored: unknown): RoomChoice[] | undefined {
  if (!Array.isArray(stored)) return undefined;
  const rows = stored.filter(isRoomChoice);
  return rows.length === stored.length ? rows : undefined;
}

/** Whether a value is a {@link RoomChoice} — the shape Homey hands back for a picked autocomplete row. */
function isRoomChoice(value: unknown): value is RoomChoice {
  const row = value as Partial<RoomChoice> | null;
  return (
    typeof row === 'object' &&
    row !== null &&
    Number.isInteger(row.id) &&
    Number.isInteger(row.mapId) &&
    typeof row.name === 'string'
  );
}

/** One room-select clean: the map, and its rooms in the order they are to be visited. */
export interface RoomClean {
  mapId: number;
  rooms: VacuumRoomTarget[];
}

/**
 * The room-select clean the picked rows ask for, or why there is none.
 *
 * Empty slots are skipped and a room picked twice is cleaned once, in the place it was first picked.
 * Rows from two different maps answer `mixedMaps` rather than being split: one room-select clean names
 * one map. `none` is a card with no room picked.
 */
export function roomCleanOf(picked: readonly unknown[]): RoomClean | 'none' | 'mixedMaps' {
  const rows = picked.filter(isRoomChoice);
  const mapId = rows[0]?.mapId;
  if (mapId === undefined) return 'none';
  if (rows.some((row) => row.mapId !== mapId)) return 'mixedMaps';
  const ids = [...new Set(rows.map((row) => row.id))];
  return { mapId, rooms: ids.map((id) => ({ id })) };
}
