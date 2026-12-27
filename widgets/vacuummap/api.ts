/**
 * A robot vacuum's map on the dashboard: its rooms, walls and no-go areas, and where the robot is.
 *
 * The map is the SDK's, as the robot last published it (`EufyDeviceBase.robotMap`); lib/vacuum-map.ts
 * reduces it to a grid a page can draw. The poll carries the robot's position and a version token;
 * the drawn map travels only when the token moves, and is computed once per change however many
 * dashboards ask. The one thing sent to the robot is a zone drawn on the map to clean. It publishes its map while it works. Until it does
 * after an app restart, the widget shows the map the device last kept (`EufyDeviceBase.rememberedMap`),
 * without the robot on it; with neither, it says so.
 */

import type { VacuumMapPlane, VacuumMapSnapshot } from '@mega-yfue/eufy-sdk';
import type { EufyApp } from '../../app.js';
import { RepeatFilter } from '../../lib/log-repeat.js';
import { drawMap, drawRobot, mapVersion, type DrawnMap, type DrawnRobot, type RememberedMap } from '../../lib/vacuum-map.js';
import { batteryLevel, capabilityValue, isOnline, widgetDevice, type WidgetDevice, type WidgetHomey, deviceIconId, widgetIcon } from '../../lib/widget.js';

interface Handler {
  homey: WidgetHomey;
  query?: Record<string, string | undefined>;
  body?: { sn?: string; mapId?: unknown; corners?: unknown };
}

/** The robot surface this widget reads — `EufyDeviceBase`, or a literal in a spec. */
interface Robot extends WidgetDevice {
  robotMap?: { snapshot: VacuumMapSnapshot; changedMs: number };
  /** How many kinds of raw map-stream frame the robot has sent — see `EufyDeviceBase.mapFrameKinds`. */
  mapFrameKinds?: number;
  /** The last drawn map the device kept — see `EufyDeviceBase.rememberedMap`. */
  rememberedMap?: RememberedMap;
  zoneMap?: number;
  cleanZone?(corners: unknown, mapId: unknown): Promise<void>;
}

/**
 * Why a widget is showing no map, in the app log — at most one line per five minutes for the same
 * reason, through the same filter the vacuum widget uses, because a dashboard polls every five seconds.
 */
const diagnosis = new RepeatFilter();

function reportNoMap(homey: WidgetHomey, device: Robot): void {
  const name = device.getName?.() ?? '';
  const message = device.mapFrameKinds
    ? `[widget:vacuummap] ${name} has sent map frames since the app started, but none became a map to draw`
    : `[widget:vacuummap] ${name} has sent no map frames since the app started`;
  const line = diagnosis.admit(message);
  if (line) (homey.app as EufyApp).log(line);
}

/**
 * The last drawing per plane, reused while the pieces it was drawn from are the same objects. Keyed
 * weakly by the plane, so a drawing goes when the robot's map does.
 */
const drawn = new WeakMap<VacuumMapPlane, { snapshot: VacuumMapSnapshot; map: DrawnMap | undefined }>();

function drawOnce(snapshot: VacuumMapSnapshot): DrawnMap | undefined {
  const plane = snapshot.plane;
  if (!plane) return undefined;
  const held = drawn.get(plane);
  const same =
    held &&
    held.snapshot.outline === snapshot.outline &&
    held.snapshot.rooms === snapshot.rooms &&
    held.snapshot.zones === snapshot.zones;
  if (same) return held.map;
  const map = drawMap(snapshot);
  drawn.set(plane, { snapshot, map });
  return map;
}

export default {
  async getState({ homey, query }: Handler): Promise<{
    name: string;
    /** The device's icon — see `deviceIconId` in lib/widget.ts. */
    icon: string | null;
    online: boolean;
    state: string | null;
    activity: string | null;
    battery: number | null;
    version: string | null;
    changedMs: number | null;
    robot: DrawnRobot | null;
    /** The id of the map a drawn zone can be cleaned on, or `null` when this robot cannot be sent one now. */
    zoneMap: number | null;
  } | null> {
    const device = widgetDevice(homey, query?.sn, 'vacuum') as Robot | undefined;
    if (!device) return null;
    const held = device.robotMap;
    const live = held ? mapVersion(held.snapshot) : null;
    const kept = live ? undefined : device.rememberedMap;
    if (!live && !kept) reportNoMap(homey, device);
    const state = capabilityValue(device, 'vacuumcleaner_state');
    const activity = capabilityValue(device, 'eufy_vacuum_clean_activity');
    return {
      name: device.getName?.() ?? String(query?.sn),
      icon: deviceIconId(device),
      online: isOnline(device),
      state: typeof state === 'string' ? state : null,
      activity: typeof activity === 'string' ? activity : null,
      battery: batteryLevel(device),
      version: live ?? kept?.version ?? null,
      changedMs: (live ? held?.changedMs : kept?.changedMs) ?? null,
      robot: (live && held && drawRobot(held.snapshot)) || null,
      zoneMap: device.zoneMap ?? null,
    };
  },

  async getMap({ homey, query }: Handler): Promise<(DrawnMap & { version: string | null }) | null> {
    const device = widgetDevice(homey, query?.sn, 'vacuum') as Robot | undefined;
    const held = device?.robotMap;
    const map = held && drawOnce(held.snapshot);
    if (map) return { ...map, version: mapVersion(held.snapshot) };
    const kept = device?.rememberedMap;
    return kept ? { ...kept.map, version: kept.version } : null;
  },

  /** Clean a zone drawn on the map: its four corners in the robot's centimetres on the map `mapId`. */
  async cleanZone({ homey, body }: Handler): Promise<{ ok: true }> {
    const device = widgetDevice(homey, body?.sn, 'vacuum') as Robot | undefined;
    if (device?.zoneMap === undefined || !device.cleanZone) throw new Error('This robot cannot clean a zone right now.');
    await device.cleanZone(body?.corners, body?.mapId);
    return { ok: true };
  },

  /** A device icon by the id a state answer carried — fetched once per id by the page. */
  async getIcon({ query }: { query?: Record<string, string | undefined> }): Promise<{ id: string; svg: string } | null> {
    return widgetIcon(query?.id);
  },
};
