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

import type { EufyApp } from '../app.js';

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

/** The `homey` a widget handler is called with — only its app is read. */
export interface WidgetHomey {
  app: unknown;
}

function app(homey: WidgetHomey): EufyApp {
  return homey.app as EufyApp;
}

/** The paired device with this serial, or `undefined` when there is none. */
export function widgetDevice(homey: WidgetHomey, sn: string | undefined): WidgetDevice | undefined {
  if (!sn) return undefined;
  return app(homey).registry.get(sn) as WidgetDevice | undefined;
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

/** How many effects the favourites picker offers at once. */
const MAX_EFFECT_CHOICES = 50;

/**
 * The light-effect rows the light widget's favourite pickers offer: the gallery's own names and
 * nothing else.
 *
 * The gallery repeats a name across ids and carries entries with no name at all. The Flow card's picker
 * keeps every id and tells the repeats apart by appending the id (`effectLabels`); a favourite is picked
 * by what it is called, so here a name is offered once — its first buildable entry in gallery order —
 * an unnamed entry is not offered, and no row carries the colour list or an id in its text. Matching is
 * on the name alone.
 */
export function favouriteEffectChoices(
  effects: readonly { lightId: number; name?: string; buildable?: boolean }[],
  query: string,
): { id: string; name: string }[] {
  const wanted = query.trim().toLowerCase();
  const seen = new Set<string>();
  const out: { id: string; name: string }[] = [];
  for (const effect of effects) {
    const name = effect.name?.trim();
    if (!effect.buildable || !name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (wanted && !key.includes(wanted)) continue;
    out.push({ id: String(effect.lightId), name });
    if (out.length === MAX_EFFECT_CHOICES) break;
  }
  return out;
}
