/**
 * Every device that reports a battery, emptiest first.
 *
 * The charge is the `measure_battery` the tiles show and "low" is the device's own `alarm_battery`
 * where it has one, so this report and the tiles cannot disagree. Nothing is asked of any device.
 */

import { batteryLevel, capabilityValue, deviceIconId, isOnline, widgetDevices, widgetIcon, type WidgetHomey } from '../../lib/widget.js';

interface Handler {
  homey: WidgetHomey;
}

/** One device as the report draws it. */
export interface BatteryRow {
  sn: string;
  name: string;
  tile: string;
  /** The device's icon — see `deviceIconId` in lib/widget.ts. */
  icon: string | null;
  battery: number;
  low: boolean;
  online: boolean;
}

export default {
  async getBatteries({ homey }: Handler): Promise<{ devices: BatteryRow[] }> {
    const devices: BatteryRow[] = [];
    for (const [sn, device] of widgetDevices(homey)) {
      const battery = batteryLevel(device);
      if (battery === null) continue;
      devices.push({
        sn,
        name: device.getName?.() ?? sn,
        tile: device.driver?.id ?? '',
        icon: deviceIconId(device),
        battery,
        low: capabilityValue(device, 'alarm_battery') === true,
        online: isOnline(device),
      });
    }
    devices.sort((a, b) => a.battery - b.battery || a.name.localeCompare(b.name));
    return { devices };
  },

  /** A device icon by the id a row carried — fetched once per id by the page. */
  async getIcon({ query }: { query?: Record<string, string | undefined> }): Promise<{ id: string; svg: string } | null> {
    return widgetIcon(query?.id);
  },
};
