/**
 * What a dashboard widget's API handler needs of the app and of a paired device.
 *
 * Structural on purpose, like the rest of `lib/`: a widget spec hands over a literal rather than a
 * Homey device, and every member is optional because the capability set is reconciled from what each
 * unit reported — a device with no battery reading is a normal device, not an error.
 *
 * Every read here is of a value the app already holds. A widget polls for as long as it is on screen,
 * so it never asks a device anything: a battery camera woken once a minute would be flat in a day.
 */

import { readFileSync } from 'node:fs';
import type { EufyApp } from '../app.js';
import { modelIconKey, modelIconSvg } from './model-icon.js';
import { TILES } from './routing.js';

/** The device surface a widget reads and writes — `EufyDeviceBase`, or a literal in a spec. */
export interface WidgetDevice {
  getName?(): string;
  getAvailable?(): boolean;
  hasCapability?(id: string): boolean;
  getCapabilityValue?(id: string): unknown;
  triggerCapabilityListener?(id: string, value: unknown): Promise<unknown>;
  /** The device's own answer to "does a write to this capability reach the device". */
  canWrite?(id: string): boolean;
  /** Whether the device has described itself to the app yet — see `EufyDeviceBase.described`. */
  described?: boolean;
  /** The pairing tile, which is the driver the device belongs to. */
  driver?: { id?: string };
  /** When the device last reported a detection in this process — see `EufyDeviceBase.lastDetectionMs`. */
  lastDetectionMs?: number;
  getCapabilities?(): string[];
  /** Whether the device installed an SDK action — see `EufyDeviceBase.hasAction`. */
  hasAction?(capability: string, method: string): boolean;
  /** A member of a bound SDK capability as it stands now — see `EufyDeviceBase.boundField`. */
  boundField?(capability: string, field: string): unknown;
  /** The device's store — `model` is the model code it was paired as. */
  getStore?(): unknown;
  /** Run an SDK action with named arguments — the path an action Flow card takes. */
  runAction?(capability: string, method: string, values: Readonly<Record<string, unknown>>): Promise<void>;
}

/** The camera surface a picture widget reads — `EufyCameraDevice`, or a literal in a spec. */
export interface WidgetCamera extends WidgetDevice {
  widgetStill?(): Promise<{ jpeg: Buffer; source: 'snapshot' | 'event'; at?: number } | undefined>;
  widgetStillVersion?: string;
  canTakeSnapshot?: boolean;
  runClientAction?(method: 'snapshot'): Promise<void>;
}

/** A camera picture as a widget receives it: a data URL, what it shows, and the version it is. */
export interface WidgetPicture {
  jpeg: string;
  source: 'snapshot' | 'event';
  at: number | null;
  version: string | null;
}

/**
 * The camera's current picture, encoded for a widget — or `null` when it has none.
 *
 * Read through `EufyCameraDevice.widgetStill`, which opens nothing; the base64 string is built per
 * request and held only while the answer is sent.
 */
export async function widgetPicture(device: WidgetCamera | undefined): Promise<WidgetPicture | null> {
  const still = await device?.widgetStill?.();
  if (!device || !still) return null;
  return {
    jpeg: `data:image/jpeg;base64,${still.jpeg.toString('base64')}`,
    source: still.source,
    at: still.at ?? null,
    version: device.widgetStillVersion ?? null,
  };
}

/** A translated string as the manifest carries it. */
type I18n = Record<string, string>;

/** The `homey` a widget handler is called with: its app, and the manifest and language it labels by. */
export interface WidgetHomey {
  app: unknown;
  /** A runtime string from `locales/`, in this Homey's language. */
  __(key: string): string;
  manifest?: {
    capabilities?: Record<string, { title?: I18n; values?: readonly { id?: string; title?: I18n }[] }>;
    flow?: {
      actions?: readonly {
        id?: string;
        args?: readonly { name?: string; title?: I18n; values?: readonly { id?: string; label?: I18n; title?: I18n }[] }[];
      }[];
    };
  };
  i18n?: { getLanguage(): string };
}

/** A manifest string in this Homey's language, else English, else `fallback`; first letter capitalised. */
function translated(homey: WidgetHomey, text: I18n | undefined, fallback: string): string {
  const language = homey.i18n?.getLanguage() ?? 'en';
  const value = text?.[language] ?? text?.en ?? fallback;
  return value.charAt(0).toLocaleUpperCase(language) + value.slice(1);
}

/** A capability's title, as the app's manifest declares it, in this Homey's language. */
export function capabilityTitle(homey: WidgetHomey, capabilityId: string): string {
  return translated(homey, homey.manifest?.capabilities?.[capabilityId]?.title, capabilityId);
}

/**
 * A Flow action card argument's title and dropdown options, as the app's manifest declares them, in
 * this Homey's language — so a widget offering the same choice as a card names it the way the card does.
 * `undefined` when the manifest has no such card or argument.
 */
export function flowArgOptions(
  homey: WidgetHomey,
  cardId: string,
  argName: string,
): { title: string; options: CapabilityOption[] } | undefined {
  const arg = homey.manifest?.flow?.actions?.find((card) => card.id === cardId)?.args?.find((a) => a.name === argName);
  if (!arg) return undefined;
  return {
    title: translated(homey, arg.title, argName),
    options: (arg.values ?? []).flatMap((value) =>
      typeof value.id === 'string'
        ? [{ id: value.id, key: value.id, title: translated(homey, value.label ?? value.title, value.id) }]
        : [],
    ),
  };
}

/** One option of an enum capability, as a widget offers it. */
export interface CapabilityOption {
  /** The value the capability holds and its listener takes. */
  id: string;
  /** The option's English title, the same in every language. */
  key: string;
  /** The option's title in this Homey's language. */
  title: string;
}

/**
 * An enum capability's options, as the app's manifest declares them, titled in this Homey's language.
 *
 * The manifest carries every language the app ships, so this is what a widget names a value by rather
 * than a second copy of the words. English is the fallback for a language an option lacks, then the id.
 */
export function capabilityOptions(homey: WidgetHomey, capabilityId: string): CapabilityOption[] {
  return (homey.manifest?.capabilities?.[capabilityId]?.values ?? []).flatMap((value) => {
    if (typeof value.id !== 'string') return [];
    const key = value.title?.en ?? value.id;
    return [{ id: value.id, key, title: translated(homey, value.title, key) }];
  });
}

function app(homey: WidgetHomey): EufyApp {
  return homey.app as EufyApp;
}

/**
 * The paired device with this serial, or `undefined` when there is none.
 *
 * `tiles` are the drivers the widget's own picker offers (`registerWidgets` in app.ts). The serial
 * comes from the caller, so without them a lock widget's endpoint would work any device it was named.
 */
export function widgetDevice(homey: WidgetHomey, sn: string | undefined, ...tiles: string[]): WidgetDevice | undefined {
  if (!sn) return undefined;
  const device = app(homey).registry.get(sn) as WidgetDevice | undefined;
  return !tiles.length || tiles.includes(device?.driver?.id ?? '') ? device : undefined;
}

/** Every paired device, keyed by serial. */
export function widgetDevices(homey: WidgetHomey): [string, WidgetDevice][] {
  return [...app(homey).registry.devices].map(([sn, device]) => [sn, device as WidgetDevice]);
}

/** One capability value, or `undefined` where this device does not have that capability. */
export function capabilityValue(device: WidgetDevice, id: string): unknown {
  if (device.hasCapability && !device.hasCapability(id)) return undefined;
  return device.getCapabilityValue?.(id);
}

/** The battery level as a whole percentage, or `null` for a device that reports none. */
export function batteryLevel(device: WidgetDevice): number | null {
  const level = capabilityValue(device, 'measure_battery');
  return typeof level === 'number' ? Math.round(level) : null;
}

/**
 * Whether Homey currently shows the device as reachable.
 *
 * A device without `getAvailable` reads as reachable: the availability decision is
 * `EufyDeviceBase.updateAvailability`'s, and a widget has no evidence of its own to overrule it with.
 */
export function isOnline(device: WidgetDevice): boolean {
  return device.getAvailable?.() ?? true;
}

/**
 * Which icon draws a device: its model's own drawing (`model:T2080`), else its tile's icon
 * (`tile:vacuum`) — the same two Homey draws the device with, the model's when it was paired with one
 * and the driver's otherwise. `null` for a device in neither.
 *
 * An id rather than the drawing itself: a drawing runs to tens of kilobytes and is the same on every
 * poll, so a page fetches each id once through {@link widgetIcon}.
 */
export function deviceIconId(device: WidgetDevice): string | null {
  const model = (device.getStore?.() as { model?: unknown } | undefined)?.model;
  const key = typeof model === 'string' ? modelIconKey(model) : undefined;
  if (key) return `model:${key}`;
  const tile = device.driver?.id;
  return tile && (TILES as readonly string[]).includes(tile) ? `tile:${tile}` : null;
}

/** The driver icons, resolved from this module so they are found from the build output and the source tree alike. */
const DRIVERS = new URL('../drivers/', import.meta.url);

/**
 * The drawing a {@link deviceIconId} names, as an SVG data URL a page can use as a mask — or `null`
 * for an id that names nothing. Only an id naming bundled artwork or a known tile reaches the
 * filesystem.
 */
export function widgetIcon(id: string | undefined): { id: string; svg: string } | null {
  if (!id) return null;
  let svg: string | undefined;
  if (id.startsWith('model:')) svg = modelIconSvg(id.slice(6));
  else if (id.startsWith('tile:') && (TILES as readonly string[]).includes(id.slice(5))) {
    try {
      svg = readFileSync(new URL(`${id.slice(5)}/assets/icon.svg`, DRIVERS), 'utf8');
    } catch {
      svg = undefined;
    }
  }
  return svg ? { id, svg: `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}` } : null;
}
