/**
 * Lock and unlock a smart lock from the dashboard.
 *
 * Reads and writes the standard `locked` capability rather than the SDK's verbs directly, so the
 * widget, the device tile and any Flow all move the same value — the capability's write IS the verb
 * (see the `locked` install in lib/capability-map.ts).
 */

import type { EufyApp } from '../../app.js';
import { batteryLevel, capabilityValue, isOnline, widgetDevice, type WidgetDevice, type WidgetHomey } from '../../lib/widget.js';

interface Handler {
  homey: WidgetHomey;
  query?: Record<string, string | undefined>;
  body?: { sn?: string; locked?: unknown };
}

const LOCKED = 'locked';

/** Why the button is dead, when it is — the same three answers the vacuum widget gives. */
type Blocked = 'no-state' | 'not-ready' | 'no-verbs';

function blocked(device: WidgetDevice): Blocked | null {
  if (!device.hasCapability?.(LOCKED)) return 'no-state';
  if (!device.canWrite || device.canWrite(LOCKED)) return null;
  return device.described === false ? 'not-ready' : 'no-verbs';
}

export default {
  async getLock({ homey, query }: Handler): Promise<{
    name: string;
    locked: boolean | null;
    battery: number | null;
    online: boolean;
    controllable: boolean;
    blocked: Blocked | null;
  } | null> {
    const device = widgetDevice(homey, query?.sn, 'lock');
    if (!device) return null;
    const locked = capabilityValue(device, LOCKED);
    const why = blocked(device);
    return {
      name: device.getName?.() ?? String(query?.sn),
      locked: typeof locked === 'boolean' ? locked : null,
      battery: batteryLevel(device),
      online: isOnline(device),
      controllable: why === null,
      blocked: why,
    };
  },

  async setLock({ homey, body }: Handler): Promise<{ ok: true }> {
    const device = widgetDevice(homey, body?.sn, 'lock');
    if (!device) throw new Error('That lock is not paired any more.');
    if (typeof body?.locked !== 'boolean') throw new Error(`Unknown lock state: ${String(body?.locked)}`);
    if (blocked(device) !== null || !device.triggerCapabilityListener) {
      throw new Error('This lock has not reported its lock commands, so Homey can only show its state.');
    }
    (homey.app as EufyApp).log(`[widget:lock] ${device.getName?.() ?? ''} → ${body.locked ? 'lock' : 'unlock'}`);
    await device.triggerCapabilityListener(LOCKED, body.locked);
    return { ok: true };
  },
};
