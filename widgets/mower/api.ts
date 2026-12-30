/**
 * Pause, resume and dock a robot mower from the dashboard.
 *
 * A mower reports no activity and has no `vacuumcleaner_state`, so this runs the three verbs its Flow
 * cards run and answers no state; the page, generated from the vacuum's, then lights no button. There is
 * no verb that starts a new job, which is why the first button reads *Resume*.
 */

import type { EufyApp } from '../../app.js';
import { batteryLevel, isOnline, widgetDevice, deviceIconId, widgetIcon } from '../../lib/widget.js';

interface Handler {
  homey: { app: unknown };
  query?: Record<string, string | undefined>;
  body?: { sn?: string; state?: string };
}

const MOWER = 'mower';

/** The page's three buttons, by the state each one sends → the verb behind it. */
const VERBS: Readonly<Record<string, string>> = {
  cleaning: 'resumeMowing',
  stopped: 'pauseMowing',
  docked: 'returnToDock',
};

export default {
  async getState({ homey, query }: Handler) {
    const device = widgetDevice(homey, query?.sn, MOWER);
    if (!device) return null;
    const controllable = Object.values(VERBS).every((verb) => device.hasAction?.(MOWER, verb));
    return {
      name: device.getName?.() ?? String(query?.sn),
      icon: deviceIconId(device),
      state: null,
      activity: null,
      battery: batteryLevel(device),
      online: isOnline(device),
      controllable,
      blocked: controllable ? null : device.described === false ? 'not-ready' : 'no-verbs',
    };
  },

  async setState({ homey, body }: Handler): Promise<{ ok: true }> {
    const device = widgetDevice(homey, body?.sn, MOWER);
    if (!device) throw new Error('That mower is not paired any more.');
    const verb = VERBS[String(body?.state)];
    if (!verb) throw new Error(`Unknown state: ${String(body?.state)}`);
    if (!device.runAction || !device.hasAction?.(MOWER, verb)) {
      throw new Error('This mower has not reported its commands, so Homey can only show its state.');
    }
    (homey.app as EufyApp).log(`[widget:mower] ${device.getName?.() ?? ''} → ${verb}`);
    await device.runAction(MOWER, verb, {});
    return { ok: true };
  },

  /** A device icon by the id a state answer carried — fetched once per id by the page. */
  async getIcon({ query }: { query?: Record<string, string | undefined> }): Promise<{ id: string; svg: string } | null> {
    return widgetIcon(query?.id);
  },
};
