/**
 * Detections that happened together across devices — someone crossing the drive, then the porch,
 * then pressing the doorbell — grouped into incidents from the app's activity record.
 *
 * The grouping is `incidents()` in lib/activity.ts; this only chooses the gap, the filter and how many,
 * and shows each device under the name it has now.
 */

import type { EufyApp } from '../../app.js';
import { DEFAULT_INCIDENT_GAP_MS, incidents, type Incident } from '../../lib/activity.js';
import { widgetDevice, type WidgetHomey } from '../../lib/widget.js';

interface Handler {
  homey: WidgetHomey;
  query?: Record<string, string | undefined>;
}

/** The gaps the widget offers, in seconds — anything else falls back to the default. */
const GAPS_S = [60, 120, 300];

/** The most incidents one answer carries. */
const MAX_ROWS = 10;

export default {
  async getIncidents({ homey, query }: Handler): Promise<{ incidents: Incident[]; now: number }> {
    const gapS = Number(query?.gap);
    const gapMs = GAPS_S.includes(gapS) ? gapS * 1000 : DEFAULT_INCIDENT_GAP_MS;
    const linkedOnly = query?.show !== 'all';
    const asked = Number(query?.rows);
    const rows = Number.isInteger(asked) && asked > 0 ? Math.min(asked, MAX_ROWS) : 5;
    const record = (homey.app as EufyApp).activity;
    const found = incidents(record?.recent() ?? [], gapMs)
      .filter((incident) => !linkedOnly || incident.linked)
      .slice(0, rows)
      .map((incident) => ({
        ...incident,
        devices: incident.devices.map((d) => ({ ...d, name: widgetDevice(homey, d.sn)?.getName?.() ?? d.name })),
      }));
    return { incidents: found, now: Date.now() };
  },
};
