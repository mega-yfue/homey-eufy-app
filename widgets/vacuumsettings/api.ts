/**
 * A robot vacuum's cleaning settings on the dashboard — suction, and the cleaning type, intensity and
 * water level — offering only what this robot has and can be set to, and optionally a button that
 * starts it cleaning and, while it cleans, stops it.
 *
 * Two write paths, each the one the rest of the app already uses for the same setting:
 *
 * - Suction is the robot's own capability, written through its capability listener exactly as the
 *   tile's picker is. It is the per-robot variant the robot carries, so its options are the levels this
 *   model offers (`DEVICE_DOMAINS` in lib/capability-map).
 * - Cleaning type, intensity and water level travel in ONE SDK call, `setCleanParam`, the call the *Set
 *   cleaning options* Flow card makes. Changing one therefore restates the other two, so they are offered
 *   only where the robot installed that call AND has reported all three: sending a value it never stated
 *   would be inventing it. Their names and options are the card's own, in the Homey's language.
 *
 * The start and stop presses are the vacuum widget's own Clean and Pause presses (`setState` in
 * widgets/vacuum/api.ts), gated the same way, so the two cannot disagree about whether this robot can be
 * commanded.
 *
 * Every read is of state the app already holds; nothing is asked of the robot to fill the widget.
 */

import type { EufyApp } from '../../app.js';
import vacuum, { blocked } from '../vacuum/api.js';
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
  kind: 'enum';
  /** The current value: an option id, or `null` where the robot has not reported it. */
  value: string | null;
  /** The choices. */
  options: CapabilityOption[];
  /** Whether a change can be sent now. */
  writable: boolean;
}

const SUCTION_BASE = customIdFor('suction', 'suction');

/** The SDK capability and call that carry the three cleaning options, and their argument names. */
const CLEAN = 'vacuum_clean';
const SET_CLEAN_PARAM = 'setCleanParam';
const CLEAN_PARAMS = ['cleanType', 'cleanExtent', 'mopLevel'] as const;
type CleanParam = (typeof CLEAN_PARAMS)[number];

/**
 * The order an option row reads in, where it is not the order the card lists it in.
 *
 * The card lists an intensity in wire order — normal, narrow, quick. A row of buttons reads as a scale,
 * so the widget lists it from the lightest to the most thorough: quick, normal, then narrow, which the
 * card names "Deep".
 */
const OPTION_ORDER: Partial<Record<CleanParam, readonly string[]>> = {
  cleanExtent: ['quick', 'normal', 'narrow'],
};

/** `options` in {@link OPTION_ORDER}'s order for `name`, any it does not name kept after, as listed. */
function ordered(name: CleanParam, options: CapabilityOption[]): CapabilityOption[] {
  const order = OPTION_ORDER[name];
  if (!order) return options;
  const rank = (id: string) => (order.includes(id) ? order.indexOf(id) : order.length);
  return [...options].sort((a, b) => rank(a.id) - rank(b.id));
}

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

/** Whether the robot is cleaning: its own activity where the SDK installed it, else the standard state. */
function isCleaning(device: WidgetDevice): boolean {
  const activity = capabilityValue(device, 'eufy_vacuum_clean_activity');
  if (typeof activity === 'string') return activity === 'cleaning';
  return capabilityValue(device, 'vacuumcleaner_state') === 'cleaning';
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
  const current = device.hasAction?.(CLEAN, SET_CLEAN_PARAM) ? currentCleanParams(device) : undefined;
  if (current) {
    const card = actionIdFor('vacuum', SET_CLEAN_PARAM);
    for (const name of CLEAN_PARAMS) {
      const arg = flowArgOptions(homey, card, name);
      if (!arg) continue;
      settings.push({ id: name, title: arg.title, kind: 'enum', value: current[name], options: ordered(name, arg.options), writable: true });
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
    /** Whether the robot can be started and stopped from here, and whether it is cleaning now. */
    start: { available: boolean; cleaning: boolean };
  } | null> {
    const device = widgetDevice(homey, query?.sn, 'vacuum');
    if (!device) return null;
    return {
      name: device.getName?.() ?? String(query?.sn),
      icon: deviceIconId(device),
      online: isOnline(device),
      settings: cleaningSettings(homey, device),
      start: { available: blocked(device) === null, cleaning: isCleaning(device) },
    };
  },

  /** Start the robot cleaning — the vacuum widget's own Clean press. */
  async startCleaning({ homey, body }: Handler): Promise<{ ok: true }> {
    return vacuum.setState({ homey, body: { sn: body?.sn, state: 'cleaning' } });
  },

  /** Stop the robot where it is — the vacuum widget's own Pause press. */
  async stopCleaning({ homey, body }: Handler): Promise<{ ok: true }> {
    return vacuum.setState({ homey, body: { sn: body?.sn, state: 'stopped' } });
  },

  async setSetting({ homey, body }: Handler): Promise<{ ok: true }> {
    const device = widgetDevice(homey, body?.sn, 'vacuum');
    if (!device) throw new Error('That robot is not paired any more.');
    const setting = cleaningSettings(homey, device).find((s) => s.id === body?.id);
    if (!setting || !setting.writable) throw new Error('This robot does not offer that setting.');
    const value = body?.value;
    if (!setting.options.some((o) => o.id === value)) {
      throw new Error(`Unknown value for ${setting.title}: ${String(value)}`);
    }
    (homey.app as EufyApp).log(`[widget:vacuumsettings] ${device.getName?.() ?? ''} → ${setting.id} ${String(value)}`);

    if (setting.id === 'suction') {
      const capability = suctionId(device);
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
