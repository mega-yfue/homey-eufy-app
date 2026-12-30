/**
 * Serial → Homey device index, and the single subscription that fans SDK events out to them.
 *
 * Every device event goes through one `eufy.on("event", …)` listener. That catch-all fires for every
 * semantic event with the payload tagged by `eventName`, so the app never registers a listener per
 * event name — which also means an event the SDK adds later arrives without an app change, and a
 * re-login cannot leave duplicate listeners behind.
 */

import { CusPushEvent } from '@mega-yfue/eufy-sdk';

/** The logging surface this needs of the Homey App — narrow, so a test can pass a plain object. */
export interface Logger {
  log(...args: unknown[]): void;
  error(...args: unknown[]): void;
}

/** A device this registry can deliver to. Every handler is optional; missing ones are skipped. */
export interface EufyEventTarget {
  onEufyEvent?(event: unknown): unknown;
  onEufyCapabilities?(info: unknown): unknown;
  onEufyState?(state: unknown): unknown;
  onEufyAvailability?(observation: unknown): unknown;
  /**
   * A raw push arrived for this device, carrying the payload the semantic events are decoded from.
   *
   * Delivered BEFORE those events, because that is the order the SDK emits them in — `push` first,
   * then every semantic event decoded from the same message, in one synchronous handler. A device
   * that wants what the semantic event dropped (who was recognised, how many people) reads it here
   * and uses it when the event lands, rather than correlating two streams by timing.
   */
  onEufyPush?(push: unknown): unknown;
  /** The device's map changed — the SDK's `map` event, carrying the whole snapshot it now holds. */
  onEufyMap?(info: unknown): unknown;
  /** One raw frame off the device's map stream — the SDK's `mapFrame` event, before any decode. */
  onEufyMapFrame?(info: unknown): unknown;
  /**
   * One raw MQTT message on the device's `biz/…/res` topic — the SDK's `message` event for that topic,
   * whether or not the SDK went on to read it as a map frame.
   */
  onEufyBizMessage?(message: unknown): unknown;
  /**
   * A write the transport carried but the device never showed applied — the SDK's
   * `commandUnconfirmed` event, raised once the readback deadline passed without a match.
   */
  onEufyUnconfirmed?(info: unknown): unknown;
}

/** The client surface this subscribes to — `EufyMega`, or a fake in a test. */
export interface EventSource {
  // Deliberately loose. `EufyMega.on` is typed per event name, so a single signature covering every
  // event cannot be written structurally; the payloads are narrowed where they are read instead.
  /* eslint-disable @typescript-eslint/no-explicit-any */
  on(event: any, listener: any): unknown;
  off(event: any, listener: any): unknown;
  /* eslint-enable @typescript-eslint/no-explicit-any */
}

type Handler = keyof EufyEventTarget;

/** The field names of every level of a raw push, outermost first. Names only: the values are the user's. */
function pushFields(push: unknown): string {
  const levels: string[] = [];
  let level = (push as { raw?: { payload?: unknown } } | null | undefined)?.raw?.payload;
  while (level) {
    if (typeof level === 'string') {
      try {
        level = JSON.parse(level);
      } catch {
        break;
      }
    }
    if (!level || typeof level !== 'object') break;
    levels.push(Object.keys(level).sort().join(', '));
    level = (level as { payload?: unknown }).payload;
  }
  return levels.join(' > ');
}

/** The envelope fields that say what kind of push it is. Codes, not the user's own words. */
const KIND_FIELDS = ['type', 'biz_type', 'origin', 'channel_id'] as const;

/**
 * What a push without an event type says about its kind: the {@link KIND_FIELDS} and the form of its
 * `payload`, never the payload's content. A value that is long, or holds an id-like run, is withheld.
 */
function untypedPush(push: unknown): string {
  const envelope = (push as { raw?: { payload?: unknown } } | null | undefined)?.raw?.payload;
  if (!envelope || typeof envelope !== 'object') return '';
  const fields = envelope as Record<string, unknown>;
  const codes = KIND_FIELDS.filter((key) => fields[key] !== undefined).map((key) => {
    const value = String(fields[key]);
    return `${key}=${/^[\w.-]{0,24}$/.test(value) && !/(?=[a-z]*\d)[a-z\d]{10}/i.test(value) ? value : `<${value.length} chars>`}`;
  });
  const { payload } = fields;
  const form = typeof payload !== 'string' ? (payload === null ? 'null' : typeof payload) : `text, ${payload.length} chars${payload.includes('\uFFFD') ? ', not UTF-8' : ''}`;
  return ` kind: ${[...codes, `payload=${form}`].join(', ')}`;
}

/**
 * What an alarm or guard mode push says happened: its `type` (how an alarm started or was stopped) and `mode`.
 * Codes, never user data. Logged because the SDK reads an alarm stop it does not know as an alarm.
 */
function pushCodes(push: unknown): string {
  const { eventType, payload } = (push ?? {}) as { eventType?: unknown; payload?: Record<string, unknown> };
  if (eventType !== CusPushEvent.ALARM && eventType !== CusPushEvent.MODE_SWITCH) return '';
  return ['type', 'mode'].map((key) => (typeof payload?.[key] === 'number' ? ` ${key}=${payload[key]}` : '')).join('');
}

export class Registry {
  private readonly app: Logger;
  readonly devices = new Map<string, EufyEventTarget>();
  private unsubscribe?: () => void;

  /** The push shapes already logged this run, so each is logged once and a new field still shows. */
  private readonly pushShapes = new Set<string>();

  constructor(app: Logger) {
    this.app = app;
  }

  /** Index a Homey device by serial. Called from the device's own `onInit`. */
  register(sn: string, device: EufyEventTarget): void {
    this.devices.set(sn, device);
  }

  unregister(sn: string): void {
    this.devices.delete(sn);
  }

  get(sn: string): EufyEventTarget | undefined {
    return this.devices.get(sn);
  }

  /** Attach to a freshly built client. Safe to call again after a re-login. */
  attach(eufy: EventSource): void {
    this.detach();

    const sn = (payload: unknown, ...keys: string[]): string | undefined => {
      const record = payload as Record<string, unknown> | null | undefined;
      for (const key of keys) if (typeof record?.[key] === 'string') return record[key] as string;
      return undefined;
    };

    const onEvent = (e: unknown) => this.dispatch('onEufyEvent', sn(e, 'deviceSn', 'stationSn'), e);
    const onPush = (p: unknown) => {
      const id = sn(p, 'deviceSn', 'stationSn');
      // Every push, paired or not: a report of a detection that never reached Homey has to show whether
      // eufy sent it at all. The model prefix only — the rest of a serial identifies the unit.
      this.app.log(`[push] eventType=${String((p as { eventType?: unknown } | null | undefined)?.eventType)} ${id ? `${id.slice(0, 5)} ${this.devices.has(id) ? 'paired' : 'not paired'}` : 'no serial'}${pushCodes(p)}`);
      const shape = `eventType=${String((p as { eventType?: unknown } | null | undefined)?.eventType)} ${id?.slice(0, 5) ?? 'no serial'} fields: ${pushFields(p)}${(p as { eventType?: unknown } | null | undefined)?.eventType == null ? untypedPush(p) : ''}`;
      if (!this.pushShapes.has(shape)) {
        this.pushShapes.add(shape);
        this.app.log(`[push] ${shape}`);
      }
      this.dispatch('onEufyPush', id, p);
    };
    const onCapabilities = (i: unknown) => this.dispatch('onEufyCapabilities', sn(i, 'deviceSn'), i);
    const onState = (s: unknown) => this.dispatch('onEufyState', sn(s, 'sn'), s);
    const onAvailability = (o: unknown) => this.dispatch('onEufyAvailability', sn(o, 'deviceSn', 'sn'), o);
    const onMap = (m: unknown) => this.dispatch('onEufyMap', sn(m, 'deviceSn'), m);
    const onMapFrame = (f: unknown) => this.dispatch('onEufyMapFrame', sn(f, 'deviceSn'), f);
    const onUnconfirmed = (u: unknown) => this.dispatch('onEufyUnconfirmed', sn(u, 'sn'), u);
    const onMessage = (m: unknown) => {
      const topic = (m as { topic?: unknown } | null | undefined)?.topic;
      if (typeof topic === 'string' && topic.startsWith('biz/') && topic.endsWith('/res')) {
        this.dispatch('onEufyBizMessage', sn(m, 'deviceSn'), m);
      }
    };

    eufy.on('event', onEvent);
    eufy.on('push', onPush);
    eufy.on('deviceCapabilities', onCapabilities);
    eufy.on('deviceState', onState);
    eufy.on('availability', onAvailability);
    eufy.on('map', onMap);
    eufy.on('mapFrame', onMapFrame);
    eufy.on('commandUnconfirmed', onUnconfirmed);
    eufy.on('message', onMessage);

    this.unsubscribe = () => {
      eufy.off('event', onEvent);
      eufy.off('push', onPush);
      eufy.off('deviceCapabilities', onCapabilities);
      eufy.off('deviceState', onState);
      eufy.off('availability', onAvailability);
      eufy.off('map', onMap);
      eufy.off('mapFrame', onMapFrame);
      eufy.off('commandUnconfirmed', onUnconfirmed);
      eufy.off('message', onMessage);
    };
  }

  detach(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  /**
   * Deliver to the one device that owns the serial.
   *
   * An event for a serial Homey has not paired is normal — the account holds devices the user chose
   * not to add — so it is dropped silently rather than logged, which would otherwise produce a steady
   * stream of noise from every unpaired camera.
   */
  private dispatch(method: Handler, sn: string | undefined, payload: unknown): void {
    if (!sn) return;
    const device = this.devices.get(sn);
    const handler = device?.[method];
    if (!device || typeof handler !== 'function') return;
    try {
      const result = (handler as (p: unknown) => unknown).call(device, payload);
      // Device handlers are async; an unhandled rejection is fatal on some Homey platforms.
      if (result instanceof Promise) result.catch((err: unknown) => this.app.error(method, err));
    } catch (err) {
      this.app.error(`[registry] ${method} threw for ${sn.slice(0, 5)}`, err);
    }
  }
}
