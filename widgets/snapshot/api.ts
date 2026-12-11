/**
 * A camera's latest picture on the dashboard, and a button that takes a new one.
 *
 * Polling reads only {@link EufyCameraDevice.widgetStillVersion}, which costs nothing; the picture
 * itself travels when that token moves, and a camera is opened only when the button is pressed — the
 * same `runClientAction('snapshot')` the tile's button and the Flow card run.
 */

import type { EufyApp } from '../../app.js';
import { isOnline, widgetDevice, widgetPicture, type WidgetCamera, type WidgetHomey, type WidgetPicture } from '../../lib/widget.js';

interface Handler {
  homey: WidgetHomey;
  query?: Record<string, string | undefined>;
  body?: { sn?: string };
}

function camera(homey: WidgetHomey, sn: string | undefined): WidgetCamera | undefined {
  return widgetDevice(homey, sn, 'camera', 'doorbell') as WidgetCamera | undefined;
}

export default {
  async getState({ homey, query }: Handler): Promise<{
    name: string;
    online: boolean;
    version: string | null;
    canSnapshot: boolean;
  } | null> {
    const device = camera(homey, query?.sn);
    if (!device) return null;
    return {
      name: device.getName?.() ?? String(query?.sn),
      online: isOnline(device),
      version: device.widgetStillVersion ?? null,
      canSnapshot: Boolean(device.canTakeSnapshot && device.runClientAction),
    };
  },

  async getImage({ homey, query }: Handler): Promise<WidgetPicture | null> {
    return widgetPicture(camera(homey, query?.sn));
  },

  async takeSnapshot({ homey, body }: Handler): Promise<{ ok: true }> {
    const device = camera(homey, body?.sn);
    if (!device) throw new Error('That camera is not paired any more.');
    if (!device.canTakeSnapshot || !device.runClientAction) {
      throw new Error('This camera cannot take a snapshot here; it shows its latest event picture instead.');
    }
    (homey.app as EufyApp).log(`[widget:snapshot] ${device.getName?.() ?? ''} → snapshot`);
    await device.runClientAction('snapshot');
    return { ok: true };
  },
};
