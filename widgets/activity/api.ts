/**
 * What happened recently, newest first, from the app's in-memory record (lib/activity.ts).
 *
 * The record keeps the name a device had when it reported; a row is shown under the name the device
 * has NOW where it is still paired, so a renamed camera does not show up under two names.
 */

import type { EufyApp } from '../../app.js';
import type { ActivityEntry } from '../../lib/activity.js';
import { widgetDevice, type WidgetHomey } from '../../lib/widget.js';

interface Handler {
  homey: WidgetHomey;
  query?: Record<string, string | undefined>;
}

/** The row counts the widget offers, so a query cannot ask for more than the record holds. */
const MAX_ROWS = 20;

export default {
  async getActivity({ homey, query }: Handler): Promise<{ entries: ActivityEntry[]; now: number }> {
    const asked = Number(query?.rows);
    const rows = Number.isInteger(asked) && asked > 0 ? Math.min(asked, MAX_ROWS) : 10;
    const only = query?.sn || undefined;
    const record = (homey.app as EufyApp).activity;
    const entries = (record?.recent() ?? [])
      .filter((entry) => !only || entry.sn === only)
      .slice(0, rows)
      .map((entry) => ({ ...entry, name: widgetDevice(homey, entry.sn)?.getName?.() ?? entry.name }));
    return { entries, now: Date.now() };
  },
};
