/**
 * Data for the camera widget.
 *
 * Runs in the app, so the frontend receives exactly the two things it renders rather than guessing at
 * Homey's device JSON. The image URL is the camera's snapshot image, which Homey serves itself — the
 * same picture the device tile shows.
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

    // Homey serves the camera's snapshot image itself; `undefined` before an image exists (nothing
    // paired yet, or no thumbnail received) becomes an empty string the widget renders as blank.
    const url = app.snapshotUrlFor(sn);
    if (!url) return null;
    return {
      name: typeof device.getName === 'function' ? device.getName() : sn,
      url,
    };
  },
};
