/**
 * A camera's latest picture on the dashboard, and a button that takes a new one.
 *
 * Polling reads only {@link EufyCameraDevice.widgetStillVersion}, which costs nothing; the picture
 * itself travels when that token moves, and a camera is opened only when the button is pressed — the
 * same `runClientAction('snapshot')` the tile's button and the Flow card run.
 */

import type { EufyApp } from '../../app.js';
import { isOnline, widgetDevice, type WidgetDevice, type WidgetHomey } from '../../lib/widget.js';

interface Handler {
  homey: WidgetHomey;
  query?: Record<string, string | undefined>;
  body?: { sn?: string };
}

/** The camera surface this widget reads — `EufyCameraDevice`, or a literal in a spec. */
interface Camera extends WidgetDevice {
  widgetStill?(): Promise<{ jpeg: Buffer; source: 'snapshot' | 'event'; at?: number } | undefined>;
  widgetStillVersion?: string;
  canTakeSnapshot?: boolean;
  runClientAction?(method: 'snapshot'): Promise<void>;
}

function camera(homey: WidgetHomey, sn: string | undefined): Camera | undefined {
  return widgetDevice(homey, sn) as Camera | undefined;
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

  async getImage({ homey, query }: Handler): Promise<{
    jpeg: string;
    source: 'snapshot' | 'event';
    at: number | null;
    version: string | null;
  } | null> {
    const device = camera(homey, query?.sn);
    const still = await device?.widgetStill?.();
    if (!device || !still) return null;
    return {
      jpeg: `data:image/jpeg;base64,${still.jpeg.toString('base64')}`,
      source: still.source,
      at: still.at ?? null,
      version: device.widgetStillVersion ?? null,
    };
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
