/**
 * Read and change a station's guard mode from the dashboard.
 *
 * Reads and writes the station's own guard-mode capability — the one its tile shows and its Flow cards
 * set, carrying every mode the station has — through the capability listener, so the widget, the tile
 * and any Flow move the same value. The modes and their names are that capability's own, read from the
 * app's manifest in this Homey's language.
 */

import type { EufyApp } from '../../app.js';
import { capabilityOptions, capabilityValue, isOnline, widgetDevice, type CapabilityOption, type WidgetHomey, deviceIconId, widgetIcon } from '../../lib/widget.js';

interface Handler {
  homey: WidgetHomey;
  query?: Record<string, string | undefined>;
  body?: { sn?: string; mode?: unknown };
}

/** The station's guard-mode capability, generated from the SDK's `arming.mode`. */
export const GUARD_MODE = 'eufy_arming_armingmode';

export default {
  async getMode({ homey, query }: Handler): Promise<{
    name: string;
    /** The device's icon — see `deviceIconId` in lib/widget.ts. */
    icon: string | null;
    mode: string | null;
    modes: CapabilityOption[];
    online: boolean;
    alarm: boolean;
    controllable: boolean;
  } | null> {
    const device = widgetDevice(homey, query?.sn, 'station');
    if (!device) return null;
    const mode = capabilityValue(device, GUARD_MODE);
    return {
      name: device.getName?.() ?? String(query?.sn),
      icon: deviceIconId(device),
      mode: mode === null || mode === undefined ? null : String(mode),
      modes: capabilityOptions(homey, GUARD_MODE),
      online: isOnline(device),
      alarm: capabilityValue(device, 'alarm_generic') === true,
      controllable: Boolean(device.canWrite?.(GUARD_MODE)),
    };
  },

  async setMode({ homey, body }: Handler): Promise<{ ok: true }> {
    const device = widgetDevice(homey, body?.sn, 'station');
    if (!device) throw new Error('That HomeBase is not paired any more.');
    const mode = String(body?.mode ?? '');
    if (!capabilityOptions(homey, GUARD_MODE).some((option) => option.id === mode)) {
      throw new Error(`Unknown guard mode: ${mode}`);
    }
    // Through the capability listener, not setCapabilityValue: the listener is what actually reaches
    // the station. Setting the value directly would move the picker and change nothing.
    if (!device.canWrite?.(GUARD_MODE) || !device.triggerCapabilityListener) {
      throw new Error('This HomeBase has not reported its guard mode yet, so it cannot be changed here.');
    }
    (homey.app as EufyApp).log(`[widget:guard] ${device.getName?.() ?? ''} → mode ${mode}`);
    await device.triggerCapabilityListener(GUARD_MODE, mode);
    return { ok: true };
  },

  /** A device icon by the id a state answer carried — fetched once per id by the page. */
  async getIcon({ query }: { query?: Record<string, string | undefined> }): Promise<{ id: string; svg: string } | null> {
    return widgetIcon(query?.id);
  },
};
