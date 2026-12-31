/**
 * A light's power, brightness and a handful of favourite effects from its gallery, on the dashboard.
 *
 * Power and brightness are Homey's `onoff` and `dim`, written through their capability listeners so
 * the widget, the tile and any Flow move the same value. An effect is started through
 * `runRawArg('smart_light', 'setEffect', …)` — the path the *Play a light effect* Flow card runs — and
 * the favourites are picked in the widget's settings from the same list that card offers
 * (`EufyApp.lightEffectChoices`). The running effect is read off the light's effect picker
 * capability, whose value is the gallery id.
 */

import type { EufyApp } from '../../app.js';
import { capabilityValue, isOnline, widgetDevice, type WidgetDevice, type WidgetHomey, deviceIconId, widgetIcon } from '../../lib/widget.js';

interface Handler {
  homey: WidgetHomey;
  query?: Record<string, string | undefined>;
  body?: { sn?: string; on?: unknown; dim?: unknown; id?: unknown };
}

/** The light surface this widget reads — `EufyDeviceBase`, or a literal in a spec. */
interface Light extends WidgetDevice {
  runRawArg?(capability: string, method: string, value: unknown): Promise<void>;
}

/** The effect picker capability the app generates for the light's running effect. */
const RUNNING = 'eufy_smart_light_lightcloudeffectid';

function light(homey: WidgetHomey, sn: string | undefined): Light {
  const device = widgetDevice(homey, sn, 'light') as Light | undefined;
  if (!device) throw new Error(homey.__('widget.lights_unpaired'));
  return device;
}

/** Write one capability through its listener, refusing where the light would not hear it. */
async function write(homey: WidgetHomey, device: Light, id: string, value: unknown): Promise<void> {
  if (!device.canWrite?.(id) || !device.triggerCapabilityListener) {
    throw new Error(homey.__('widget.lights_read_only'));
  }
  await device.triggerCapabilityListener(id, value);
}

function log(homey: WidgetHomey, device: Light, what: string): void {
  (homey.app as EufyApp).log(`[widget:lights] ${device.getName?.() ?? ''} → ${what}`);
}

export default {
  async getLight({ homey, query }: Handler): Promise<{
    name: string;
    /** The device's icon — see `deviceIconId` in lib/widget.ts. */
    icon: string | null;
    online: boolean;
    on: boolean | null;
    dim: number | null;
    running: string | null;
    canPower: boolean;
    canDim: boolean;
    canEffect: boolean;
  } | null> {
    const device = widgetDevice(homey, query?.sn, 'light') as Light | undefined;
    if (!device) return null;
    const on = capabilityValue(device, 'onoff');
    const dim = capabilityValue(device, 'dim');
    const running = capabilityValue(device, RUNNING);
    return {
      name: device.getName?.() ?? String(query?.sn),
      icon: deviceIconId(device),
      online: isOnline(device),
      on: typeof on === 'boolean' ? on : null,
      dim: typeof dim === 'number' ? Math.round(dim * 100) : null,
      running: running === null || running === undefined ? null : String(running),
      canPower: Boolean(device.canWrite?.('onoff')),
      canDim: Boolean(device.canWrite?.('dim')),
      canEffect: typeof device.runRawArg === 'function' && Boolean(device.hasCapability?.(RUNNING)),
    };
  },

  async setPower({ homey, body }: Handler): Promise<{ ok: true }> {
    const device = light(homey, body?.sn);
    if (typeof body?.on !== 'boolean') throw new Error(`Unknown power state: ${String(body?.on)}`);
    log(homey, device, body.on ? 'on' : 'off');
    await write(homey, device, 'onoff', body.on);
    return { ok: true };
  },

  async setDim({ homey, body }: Handler): Promise<{ ok: true }> {
    const device = light(homey, body?.sn);
    const percent = Number(body?.dim);
    if (!Number.isFinite(percent) || percent < 1 || percent > 100) throw new Error(`Unknown brightness: ${String(body?.dim)}`);
    log(homey, device, `brightness ${Math.round(percent)}%`);
    await write(homey, device, 'dim', Math.round(percent) / 100);
    return { ok: true };
  },

  async playEffect({ homey, body }: Handler): Promise<{ ok: true }> {
    const device = light(homey, body?.sn);
    const id = Number(body?.id);
    if (!Number.isInteger(id)) throw new Error(`Unknown effect: ${String(body?.id)}`);
    if (!device.runRawArg) throw new Error(homey.__('widget.lights_no_effects'));
    log(homey, device, `effect ${id}`);
    await device.runRawArg('smart_light', 'setEffect', id);
    return { ok: true };
  },

  /** A device icon by the id a state answer carried — fetched once per id by the page. */
  async getIcon({ query }: { query?: Record<string, string | undefined> }): Promise<{ id: string; svg: string } | null> {
    return widgetIcon(query?.id);
  },
};
