/**
 * Play one of a doorbell's quick responses from the dashboard.
 *
 * The list is the doorbell's own — the vendor's replies and the ones recorded in the eufy app — read
 * through `EufyDeviceBase.quickResponseChoices`, the same cached fetch the Flow card's picker uses, so
 * a widget loading beside an open Flow editor shares one request with it. Playing goes through
 * `runRawArg('doorbell', 'playQuickResponse', …)`, the path the Flow card runs.
 *
 * The list is asked for when the widget loads, never on a poll: fetching it is a P2P request a battery
 * doorbell wakes to answer.
 */

import type { EufyApp } from '../../app.js';
import { isOnline, widgetDevice, type WidgetDevice, type WidgetHomey, deviceIconId, widgetIcon } from '../../lib/widget.js';

interface Handler {
  homey: WidgetHomey;
  query?: Record<string, string | undefined>;
  body?: { sn?: string; id?: unknown };
}

/** The doorbell surface this widget reads — `EufyDeviceBase`, or a literal in a spec. */
interface Doorbell extends WidgetDevice {
  quickResponseChoices?(query: string): Promise<{ id: number; name: string }[]>;
  runRawArg?(capability: string, method: string, value: unknown): Promise<void>;
}

function doorbell(homey: WidgetHomey, sn: string | undefined): Doorbell | undefined {
  return widgetDevice(homey, sn, 'doorbell') as Doorbell | undefined;
}

/** When this doorbell was last pressed in this process, from the activity record — or `null`. */
function lastRing(homey: WidgetHomey, sn: string): number | null {
  const entry = (homey.app as EufyApp).activity?.recent().find((e) => e.sn === sn && e.kind === 'doorbellPress');
  return entry?.at ?? null;
}

export default {
  async getResponses({ homey, query }: Handler): Promise<{
    name: string;
    /** The device's icon — see `deviceIconId` in lib/widget.ts. */
    icon: string | null;
    online: boolean;
    lastRing: number | null;
    now: number;
    responses: { id: number; name: string }[];
  } | null> {
    const sn = query?.sn;
    const device = doorbell(homey, sn);
    if (!device || !sn) return null;
    const responses = query?.list === '0' ? [] : ((await device.quickResponseChoices?.('')) ?? []);
    return {
      name: device.getName?.() ?? sn,
      icon: deviceIconId(device),
      online: isOnline(device),
      lastRing: lastRing(homey, sn),
      now: Date.now(),
      responses,
    };
  },

  async playResponse({ homey, body }: Handler): Promise<{ ok: true }> {
    const device = doorbell(homey, body?.sn);
    if (!device) throw new Error('That doorbell is not paired any more.');
    const id = Number(body?.id);
    if (!Number.isFinite(id)) throw new Error(`Unknown quick response: ${String(body?.id)}`);
    if (!device.runRawArg) throw new Error('This doorbell cannot play quick responses.');
    (homey.app as EufyApp).log(`[widget:quickresponse] ${device.getName?.() ?? ''} → response ${id}`);
    await device.runRawArg('doorbell', 'playQuickResponse', id);
    return { ok: true };
  },

  /** A device icon by the id a state answer carried — fetched once per id by the page. */
  async getIcon({ query }: { query?: Record<string, string | undefined> }): Promise<{ id: string; svg: string } | null> {
    return widgetIcon(query?.id);
  },
};
