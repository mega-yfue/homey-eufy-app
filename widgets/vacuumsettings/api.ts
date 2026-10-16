/**
 * A robot vacuum's cleaning settings on the dashboard — suction, Boost IQ, and the cleaning type,
 * intensity and water level — offering only what this robot has and can be set to.
 *
 * Two write paths, each the one the rest of the app already uses for the same setting:
 *
 * - Suction and Boost IQ are the robot's own capabilities, written through their capability listeners
 *   exactly as the tile's picker and toggle are. Suction is the per-robot variant the robot carries, so
 *   its options are the levels this model offers (`DEVICE_DOMAINS` in lib/capability-map).
 * - Cleaning type, intensity and water level travel in ONE SDK call, `setCleanParam`, the call the *Set
 *   cleaning options* Flow card makes. Changing one therefore restates the other two, so they are offered
 *   only where the robot installed that call AND has reported all three: sending a value it never stated
 *   would be inventing it. Their names and options are the card's own, in the Homey's language.
 *
 * Every read is of state the app already holds; nothing is asked of the robot to fill the widget.
 */

import type { EufyApp } from '../../app.js';
import { customIdFor, variantBaseOf } from '../../lib/capability-map.js';
import { actionIdFor } from '../../lib/flow.js';
import {
  capabilityOptions,
  capabilityTitle,
  capabilityValue,
  flowArgOptions,
  isOnline,
  widgetDevice,
  type CapabilityOption,
  type WidgetDevice,
  type WidgetHomey,
  deviceIconId,
  widgetIcon,
} from '../../lib/widget.js';

interface Handler {
  homey: WidgetHomey;
  query?: Record<string, string | undefined>;
  body?: { sn?: string; id?: unknown; value?: unknown };
}

/** One setting the widget offers. */
export interface CleaningSetting {
  /** What the widget posts back to change it. */
  id: string;
  title: string;
  kind: 'enum' | 'boolean';
  /** The current value: an option id, a boolean, or `null` where the robot has not reported it. */
  value: string | boolean | null;
  /** The choices, for an enum. */
  options: CapabilityOption[];
  /** Whether a change can be sent now. */
  writable: boolean;
}

const SUCTION_BASE = customIdFor('suction', 'suction');
const BOOST_IQ = customIdFor('suction', 'boostIq');

/** The SDK capability and call that carry the three cleaning options, and their argument names. */
const CLEAN = 'vacuum_clean';
const SET_CLEAN_PARAM = 'setCleanParam';
const CLEAN_PARAMS = ['cleanType', 'cleanExtent', 'mopLevel'] as const;
type CleanParam = (typeof CLEAN_PARAMS)[number];

/** The suction capability this robot carries — the base, or the variant naming its own levels. */
function suctionId(device: WidgetDevice): string | undefined {
  return device.getCapabilities?.().find((id) => variantBaseOf(id) === SUCTION_BASE);
}

/** The three cleaning options as the robot reports them now, or `undefined` while any is unreported. */
function currentCleanParams(device: WidgetDevice): Record<CleanParam, string> | undefined {
  const out: Partial<Record<CleanParam, string>> = {};
  for (const name of CLEAN_PARAMS) {
    const value = device.boundField?.(CLEAN, name);
    if (typeof value !== 'string') return undefined;
    out[name] = value;
  }
  return out as Record<CleanParam, string>;
}

/** Every setting this robot offers, in the order the widget shows them. */
export function cleaningSettings(homey: WidgetHomey, device: WidgetDevice): CleaningSetting[] {
  const settings: CleaningSetting[] = [];

  const suction = suctionId(device);
  if (suction) {
    const value = capabilityValue(device, suction);
    settings.push({
      id: 'suction',
      title: capabilityTitle(homey, suction),
      kind: 'enum',
      value: value === null || value === undefined ? null : String(value),
      options: capabilityOptions(homey, suction),
      writable: Boolean(device.canWrite?.(suction)),
    });
  }
  if (device.hasCapability?.(BOOST_IQ)) {
    const value = capabilityValue(device, BOOST_IQ);
    settings.push({
      id: 'boostIq',
      title: capabilityTitle(homey, BOOST_IQ),
      kind: 'boolean',
      value: typeof value === 'boolean' ? value : null,
      options: [],
      writable: Boolean(device.canWrite?.(BOOST_IQ)),
    });
  }

  const current = device.hasAction?.(CLEAN, SET_CLEAN_PARAM) ? currentCleanParams(device) : undefined;
  if (current) {
    const card = actionIdFor('vacuum', SET_CLEAN_PARAM);
    for (const name of CLEAN_PARAMS) {
      const arg = flowArgOptions(homey, card, name);
      if (!arg) continue;
      settings.push({ id: name, title: arg.title, kind: 'enum', value: current[name], options: arg.options, writable: true });
    }
  }
  return settings;
}

export default {
  async getSettings({ homey, query }: Handler): Promise<{
    name: string;
    /** The device's icon — see `deviceIconId` in lib/widget.ts. */
    icon: string | null;
    online: boolean;
    settings: CleaningSetting[];
  } | null> {
    const device = widgetDevice(homey, query?.sn);
    if (!device) return null;
    return {
      name: device.getName?.() ?? String(query?.sn),
      icon: deviceIconId(device),
      online: isOnline(device),
      settings: cleaningSettings(homey, device),
    };
  },

  async setSetting({ homey, body }: Handler): Promise<{ ok: true }> {
    const device = widgetDevice(homey, body?.sn);
    if (!device) throw new Error('That robot is not paired any more.');
    const setting = cleaningSettings(homey, device).find((s) => s.id === body?.id);
    if (!setting || !setting.writable) throw new Error('This robot does not offer that setting.');
    const value = body?.value;
    if (setting.kind === 'boolean' ? typeof value !== 'boolean' : !setting.options.some((o) => o.id === value)) {
      throw new Error(`Unknown value for ${setting.title}: ${String(value)}`);
    }
    (homey.app as EufyApp).log(`[widget:vacuumsettings] ${device.getName?.() ?? ''} → ${setting.id} ${String(value)}`);

    if (setting.id === 'suction' || setting.id === 'boostIq') {
      const capability = setting.id === 'suction' ? suctionId(device) : BOOST_IQ;
      if (!capability || !device.triggerCapabilityListener) throw new Error('This robot does not offer that setting.');
      await device.triggerCapabilityListener(capability, value);
      return { ok: true };
    }

    // One call carries all three: the one being changed, and the other two as the robot reports them.
    const current = currentCleanParams(device);
    if (!current || !device.runAction) throw new Error('This robot has not reported its cleaning options yet.');
    await device.runAction(CLEAN, SET_CLEAN_PARAM, { ...current, [setting.id]: value });
    return { ok: true };
  },

  /** A device icon by the id a state answer carried — fetched once per id by the page. */
  async getIcon({ query }: { query?: Record<string, string | undefined> }): Promise<{ id: string; svg: string } | null> {
    return widgetIcon(query?.id);
  },
};
