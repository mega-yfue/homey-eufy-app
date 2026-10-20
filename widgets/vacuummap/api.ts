/**
 * A robot vacuum's map on the dashboard: its rooms, walls and no-go areas, and where the robot is.
 *
 * The map is the SDK's, as the robot last published it (`EufyDeviceBase.robotMap`); lib/vacuum-map.ts
 * reduces it to a grid a page can draw. The poll carries the robot's position and a version token;
 * the drawn map travels only when the token moves, and is computed once per change however many
 * dashboards ask. The robot publishes its map while it works; until it does, a widget with no map to
 * draw asks the device to load the map the cloud last stored (`EufyDeviceBase.loadStoredMap`, itself
 * throttled), and says so in the log.
 */

import type { VacuumMapPlane, VacuumMapSnapshot } from '@mega-yfue/eufy-sdk';
import type { EufyApp } from '../../app.js';
import { RepeatFilter } from '../../lib/log-repeat.js';
import { drawMap, drawRobot, mapVersion, type DrawnMap, type DrawnRobot } from '../../lib/vacuum-map.js';
import { batteryLevel, capabilityValue, isOnline, widgetDevice, type WidgetDevice, type WidgetHomey, deviceIconId, widgetIcon } from '../../lib/widget.js';

interface Handler {
  homey: WidgetHomey;
  query?: Record<string, string | undefined>;
}

/** The robot surface this widget reads — `EufyDeviceBase`, or a literal in a spec. */
interface Robot extends WidgetDevice {
  robotMap?: { snapshot: VacuumMapSnapshot; changedMs: number };
  /** How many kinds of raw map-stream frame the robot has sent — see `EufyDeviceBase.mapFrameKinds`. */
  mapFrameKinds?: number;
  /** Load the map the cloud last stored — see `EufyDeviceBase.loadStoredMap`. */
  loadStoredMap?(): void;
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
  } | null> {
    const device = widgetDevice(homey, query?.sn) as Robot | undefined;
    if (!device) return null;
    const held = device.robotMap;
    if (!held || !mapVersion(held.snapshot)) {
      reportNoMap(homey, device);
      device.loadStoredMap?.();
    }
    const state = capabilityValue(device, 'vacuumcleaner_state');
    const activity = capabilityValue(device, 'eufy_vacuum_clean_activity');
    return {
      name: device.getName?.() ?? String(query?.sn),
      icon: deviceIconId(device),
      online: isOnline(device),
      state: typeof state === 'string' ? state : null,
      activity: typeof activity === 'string' ? activity : null,
      battery: batteryLevel(device),
      version: held ? mapVersion(held.snapshot) : null,
      changedMs: held?.changedMs ?? null,
      robot: (held && drawRobot(held.snapshot)) ?? null,
    };
  },

  async getMap({ homey, query }: Handler): Promise<(DrawnMap & { version: string | null }) | null> {
    const held = (widgetDevice(homey, query?.sn) as Robot | undefined)?.robotMap;
    const map = held && drawOnce(held.snapshot);
    return map ? { ...map, version: mapVersion(held.snapshot) } : null;
  },

  /** A device icon by the id a state answer carried — fetched once per id by the page. */
  async getIcon({ query }: { query?: Record<string, string | undefined> }): Promise<{ id: string; svg: string } | null> {
    return widgetIcon(query?.id);
  },
};
