/**
 * Every paired eufy device at a glance: reachable or not, its charge, and what it is reporting.
 *
 * One request for the whole fleet, served from the capability values the app already holds — the
 * same values the device tiles show, so the overview and the tiles cannot disagree.
 */

import { DETECTION_ALARM_IDS } from '../../lib/detection.js';
import {
  batteryLevel,
  capabilityOptions,
  capabilityValue,
  deviceIconId,
  isOnline,
  widgetDevices,
  widgetIcon,
  type CapabilityOption,
  type WidgetDevice,
  type WidgetHomey,
} from '../../lib/widget.js';
import { GUARD_MODE } from '../guard/api.js';

interface Handler {
  homey: WidgetHomey;
}

/** One device as the overview draws it. */
export interface OverviewRow {
  sn: string;
  name: string;
  tile: string;
  /** The device's icon — see `deviceIconId` in lib/widget.ts. */
  icon: string | null;
  online: boolean;
  battery: number | null;
  /** `alarm_battery` — derived from the level where the device reports one, reported where it does not. */
  lowBattery: boolean;
  /** The alarm and detection capabilities that are currently true, in {@link ALERTS} order. */
  alerts: string[];
  /** A station's guard mode, titled as its capability names it, or `null` for anything else. */
  mode: string | null;
  /** A lock's bolt (`locked`), or `null` for anything else. */
  locked: boolean | null;
  /** Whether the row belongs at the top: unreachable, alerting, or low on charge. */
  attention: boolean;
}

/**
 * The boolean capabilities that mean "something is happening here", most urgent first.
 *
 * Homey's own alarms before the latched detections, because smoke on a sensor matters more than a
 * pet on a camera. `alarm_battery` is not here: it is {@link OverviewRow.lowBattery}, drawn beside
 * the charge rather than as an alert.
 */
export const ALERTS: readonly string[] = [
  'alarm_smoke',
  'alarm_co',
  'alarm_water',
  'alarm_generic',
  'alarm_tamper',
  'alarm_contact',
  ...DETECTION_ALARM_IDS,
];

function row(sn: string, device: WidgetDevice, modes: CapabilityOption[]): OverviewRow {
  const online = isOnline(device);
  const alerts = ALERTS.filter((id) => capabilityValue(device, id) === true);
  const lowBattery = capabilityValue(device, 'alarm_battery') === true;
  const raw = capabilityValue(device, GUARD_MODE);
  const mode = raw === null || raw === undefined ? undefined : modes.find((m) => m.id === String(raw))?.title;
  const locked = capabilityValue(device, 'locked');
  return {
    sn,
    name: device.getName?.() ?? sn,
    tile: device.driver?.id ?? '',
    icon: deviceIconId(device),
    online,
    battery: batteryLevel(device),
    lowBattery,
    alerts,
    mode: typeof mode === 'string' ? mode : null,
    locked: typeof locked === 'boolean' ? locked : null,
    attention: !online || alerts.length > 0 || lowBattery,
  };
}

export default {
  async getDevices({ homey }: Handler): Promise<{ devices: OverviewRow[] }> {
    const modes = capabilityOptions(homey, GUARD_MODE);
    const devices = widgetDevices(homey)
      .map(([sn, device]) => row(sn, device, modes))
      .sort((a, b) => Number(b.attention) - Number(a.attention) || a.name.localeCompare(b.name));
    return { devices };
  },

  /** A device icon by the id a row carried — fetched once per id by the page. */
  async getIcon({ query }: { query?: Record<string, string | undefined> }): Promise<{ id: string; svg: string } | null> {
    return widgetIcon(query?.id);
  },
};
