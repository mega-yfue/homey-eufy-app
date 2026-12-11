/**
 * Up to four cameras' latest pictures side by side.
 *
 * The pictures are the ones the snapshot widget shows (`widgetPicture`), and the same bargain holds:
 * the poll reads a version token per camera and a picture is fetched only when its token moves, so a
 * dashboard showing the grid opens no camera. With no cameras chosen, the grid shows the four whose
 * last detection in this process is newest.
 */

import { isOnline, widgetDevice, widgetDevices, widgetPicture, type WidgetCamera, type WidgetHomey, type WidgetPicture } from '../../lib/widget.js';

interface Handler {
  homey: WidgetHomey;
  query?: Record<string, string | undefined>;
}

/** The tiles that carry a camera picture. */
const CAMERA_TILES = ['camera', 'doorbell'];

const SLOTS = 4;

/** The cameras the grid shows: the ones asked for, in order, else the most recently active. */
function chosen(homey: WidgetHomey, asked: string | undefined): [string, WidgetCamera][] {
  const sns = (asked ?? '').split(',').filter(Boolean).slice(0, SLOTS);
  if (sns.length) {
    return sns.flatMap((sn) => {
      const device = widgetDevice(homey, sn, 'camera', 'doorbell') as WidgetCamera | undefined;
      return device ? [[sn, device] as [string, WidgetCamera]] : [];
    });
  }
  return (widgetDevices(homey) as [string, WidgetCamera][])
    .filter(([, d]) => CAMERA_TILES.includes(d.driver?.id ?? '') && d.widgetStill)
    .sort(([, a], [, b]) => (b.lastDetectionMs ?? 0) - (a.lastDetectionMs ?? 0) || (a.getName?.() ?? '').localeCompare(b.getName?.() ?? ''))
    .slice(0, SLOTS);
}

export default {
  async getCameras({ homey, query }: Handler): Promise<{
    cameras: { sn: string; name: string; online: boolean; version: string | null; lastDetection: number | null }[];
    now: number;
  }> {
    const cameras = chosen(homey, query?.sns).map(([sn, device]) => ({
      sn,
      name: device.getName?.() ?? sn,
      online: isOnline(device),
      version: device.widgetStillVersion ?? null,
      lastDetection: device.lastDetectionMs ?? null,
    }));
    return { cameras, now: Date.now() };
  },

  async getImage({ homey, query }: Handler): Promise<WidgetPicture | null> {
    return widgetPicture(widgetDevice(homey, query?.sn, 'camera', 'doorbell') as WidgetCamera | undefined);
  },
};
