/**
 * Every door and window sensor at a glance: open or shut, and when it was last opened.
 *
 * Open is the standard `alarm_contact` the tiles show; "last opened" is the newest `opened` row in the
 * app's activity record, so it covers this process only and is absent for a sensor that has not
 * opened since the app started.
 */

import type { EufyApp } from '../../app.js';
import { batteryLevel, capabilityValue, isOnline, widgetDevices, type WidgetHomey } from '../../lib/widget.js';

interface Handler {
  homey: WidgetHomey;
}

/** One sensor as the widget draws it. */
export interface SensorRow {
  sn: string;
  name: string;
  open: boolean | null;
  online: boolean;
  battery: number | null;
  lastOpened: number | null;
}

export default {
  async getSensors({ homey }: Handler): Promise<{ sensors: SensorRow[]; now: number }> {
    const record = (homey.app as EufyApp).activity?.recent() ?? [];
    const sensors: SensorRow[] = [];
    for (const [sn, device] of widgetDevices(homey)) {
      if (!device.hasCapability?.('alarm_contact')) continue;
      const open = capabilityValue(device, 'alarm_contact');
      sensors.push({
        sn,
        name: device.getName?.() ?? sn,
        open: typeof open === 'boolean' ? open : null,
        online: isOnline(device),
        battery: batteryLevel(device),
        lastOpened: record.find((e) => e.sn === sn && e.kind === 'opened')?.at ?? null,
      });
    }
    sensors.sort((a, b) => Number(b.open === true) - Number(a.open === true) || a.name.localeCompare(b.name));
    return { sensors, now: Date.now() };
  },
};
