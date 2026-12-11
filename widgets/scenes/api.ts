/**
 * Start one of a robot vacuum's saved cleaning scenes from the dashboard.
 *
 * The scenes are the robot's own, read through `EufyDeviceBase.sceneChoices` — the list the Flow
 * card's picker offers, invalid scenes already left out — and started through
 * `runRawArg('vacuum_clean', 'startScene', …)`, the path the Flow card runs. The status line beside
 * them is the vacuum widget's: the robot's own activity where the SDK installed it, else the standard
 * state.
 */

import type { EufyApp } from '../../app.js';
import { batteryLevel, capabilityValue, isOnline, widgetDevice, type WidgetDevice, type WidgetHomey, deviceIconId, widgetIcon } from '../../lib/widget.js';

interface Handler {
  homey: WidgetHomey;
  query?: Record<string, string | undefined>;
  body?: { sn?: string; id?: unknown };
}

/** The robot surface this widget reads — `EufyDeviceBase`, or a literal in a spec. */
interface Robot extends WidgetDevice {
  sceneChoices?(query: string): Promise<{ id: number; name: string }[]>;
  runRawArg?(capability: string, method: string, value: unknown): Promise<void>;
}

function robot(homey: WidgetHomey, sn: string | undefined): Robot | undefined {
  return widgetDevice(homey, sn, 'vacuum') as Robot | undefined;
}

export default {
  async getScenes({ homey, query }: Handler): Promise<{
    name: string;
    /** The device's icon — see `deviceIconId` in lib/widget.ts. */
    icon: string | null;
    online: boolean;
    state: string | null;
    activity: string | null;
    battery: number | null;
    scenes: { id: number; name: string }[];
  } | null> {
    const device = robot(homey, query?.sn);
    if (!device) return null;
    const state = capabilityValue(device, 'vacuumcleaner_state');
    const activity = capabilityValue(device, 'eufy_vacuum_clean_activity');
    const scenes = query?.list === '0' ? [] : ((await device.sceneChoices?.('')) ?? []);
    return {
      name: device.getName?.() ?? String(query?.sn),
      icon: deviceIconId(device),
      online: isOnline(device),
      state: typeof state === 'string' ? state : null,
      activity: typeof activity === 'string' ? activity : null,
      battery: batteryLevel(device),
      scenes,
    };
  },

  async startScene({ homey, body }: Handler): Promise<{ ok: true }> {
    const device = robot(homey, body?.sn);
    if (!device) throw new Error('That robot vacuum is not paired any more.');
    const id = Number(body?.id);
    if (!Number.isInteger(id)) throw new Error(`Unknown scene: ${String(body?.id)}`);
    if (!device.runRawArg) throw new Error('This robot cannot start scenes.');
    (homey.app as EufyApp).log(`[widget:scenes] ${device.getName?.() ?? ''} → scene ${id}`);
    await device.runRawArg('vacuum_clean', 'startScene', id);
    return { ok: true };
  },

  /** A device icon by the id a state answer carried — fetched once per id by the page. */
  async getIcon({ query }: { query?: Record<string, string | undefined> }): Promise<{ id: string; svg: string } | null> {
    return widgetIcon(query?.id);
  },
};
