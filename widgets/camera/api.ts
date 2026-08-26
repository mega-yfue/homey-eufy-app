/**
 * Data for the camera widget.
 *
 * Runs in the app, so the frontend receives exactly the two things it renders rather than guessing at
 * Homey's device JSON. The image comes from this app's own media server, so the widget and the device
 * tile show the same picture from the same source.
 */

import type { EufyApp } from '../../app.js';

interface Handler {
  homey: { app: unknown };
  query?: Record<string, string | undefined>;
}

export default {
  async getCamera({ homey, query }: Handler): Promise<{ name: string; url: string } | null> {
    const app = homey.app as EufyApp;
    const sn = query?.sn;
    if (!sn) return null;

    const device = app.registry.get(sn) as { getName?: () => string } | undefined;
    if (!device) return null;

    return {
      name: typeof device.getName === 'function' ? device.getName() : sn,
      // The retained thumbnail, never `?fresh=1`: a dashboard polls forever and a live burst on every
      // refresh would flatten a battery camera.
      url: await app.snapshotUrlFor(sn),
    };
  },
};
