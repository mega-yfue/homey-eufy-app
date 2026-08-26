/**
 * Read and change a HomeBase's guard mode from the dashboard.
 *
 * Reads and writes the standard `homealarm_state` capability rather than the eufy mode directly, so
 * the widget, the device tile and any Flow all move the same value.
 */

import type { EufyApp } from '../../app.js';

interface Station {
  getName?(): string;
  getCapabilityValue?(id: string): unknown;
  setCapabilityValue?(id: string, value: unknown): Promise<unknown>;
  triggerCapabilityListener?(id: string, value: unknown): Promise<unknown>;
}

interface Handler {
  homey: { app: unknown };
  query?: Record<string, string | undefined>;
  body?: { sn?: string; mode?: string };
}

const MODES = ['armed', 'partially_armed', 'disarmed'];

function station(homey: Handler['homey'], sn: string | undefined): Station | undefined {
  if (!sn) return undefined;
  return (homey.app as EufyApp).registry.get(sn) as Station | undefined;
}

export default {
  async getMode({ homey, query }: Handler): Promise<{ name: string; mode: string | null } | null> {
    const device = station(homey, query?.sn);
    if (!device) return null;
    const mode = device.getCapabilityValue?.('homealarm_state');
    return {
      name: device.getName?.() ?? String(query?.sn),
      mode: typeof mode === 'string' ? mode : null,
    };
  },

  async setMode({ homey, body }: Handler): Promise<{ ok: true }> {
    const device = station(homey, body?.sn);
    if (!device) throw new Error('That HomeBase is not paired any more.');
    if (!body?.mode || !MODES.includes(body.mode)) throw new Error(`Unknown guard mode: ${String(body?.mode)}`);

    // Through the capability listener, not setCapabilityValue: the listener is what actually reaches
    // the device. Setting the value directly would move the dial and change nothing.
    if (!device.triggerCapabilityListener) throw new Error('This HomeBase cannot change guard mode.');
    await device.triggerCapabilityListener('homealarm_state', body.mode);
    return { ok: true };
  },
};
