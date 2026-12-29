import { test } from 'vitest';
import assert from 'node:assert/strict';
import { Registry, type EufyEventTarget, type EventSource, type Logger } from '../lib/registry.js';

/** A logger that records rather than prints, so a test can assert on what was reported. */
function recorder(): Logger & { logs: unknown[][]; errors: unknown[][] } {
  const logs: unknown[][] = [];
  const errors: unknown[][] = [];
  return { logs, errors, log: (...a) => void logs.push(a), error: (...a) => void errors.push(a) };
}

/** A stand-in for the SDK client that lets a test fire events by name. */
function fakeClient(): EventSource & { fire(event: string, payload: unknown): void; listenerCount(): number } {
  const listeners = new Map<string, Set<(p: unknown) => void>>();
  return {
    on(event: string, listener: (p: unknown) => void) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(listener);
      return this;
    },
    off(event: string, listener: (p: unknown) => void) {
      listeners.get(event)?.delete(listener);
      return this;
    },
    fire(event, payload) {
      for (const l of listeners.get(event) ?? []) l(payload);
    },
    listenerCount: () => [...listeners.values()].reduce((n, s) => n + s.size, 0),
  };
}

test('an event is delivered to the device that owns the serial', () => {
  const registry = new Registry(recorder());
  const client = fakeClient();
  const seen: unknown[] = [];
  registry.register('SN-1', { onEufyEvent: (e) => void seen.push(e) });
  registry.attach(client);

  client.fire('event', { eventName: 'motion', deviceSn: 'SN-1' });
  assert.deepEqual(seen, [{ eventName: 'motion', deviceSn: 'SN-1' }]);
});

test('an event is not delivered to any other device', () => {
  const registry = new Registry(recorder());
  const client = fakeClient();
  const mine: unknown[] = [];
  const theirs: unknown[] = [];
  registry.register('SN-1', { onEufyEvent: (e) => void mine.push(e) });
  registry.register('SN-2', { onEufyEvent: (e) => void theirs.push(e) });
  registry.attach(client);

  client.fire('event', { deviceSn: 'SN-1' });
  assert.equal(mine.length, 1);
  assert.equal(theirs.length, 0);
});

test('an event for an unpaired serial is dropped silently', () => {
  // The account holds devices the user chose not to add. Logging those would be a steady stream of
  // noise from every unpaired camera.
  const app = recorder();
  const registry = new Registry(app);
  const client = fakeClient();
  registry.attach(client);

  client.fire('event', { deviceSn: 'NOT-PAIRED' });
  assert.deepEqual(app.errors, []);
  assert.deepEqual(app.logs, []);
});

test('an event with no serial at all is dropped', () => {
  const app = recorder();
  const registry = new Registry(app);
  registry.attach(fakeClient());
  const client = fakeClient();
  registry.attach(client);
  client.fire('event', {});
  client.fire('event', null);
  assert.deepEqual(app.errors, []);
});

test('a camera event falls back to the station serial', () => {
  // Some events are tagged only with the station that carried them.
  const registry = new Registry(recorder());
  const client = fakeClient();
  const seen: unknown[] = [];
  registry.register('STATION-1', { onEufyEvent: (e) => void seen.push(e) });
  registry.attach(client);

  client.fire('event', { stationSn: 'STATION-1' });
  assert.equal(seen.length, 1);
});

test('each event kind reaches its own handler', () => {
  const registry = new Registry(recorder());
  const client = fakeClient();
  const calls: string[] = [];
  registry.register('SN-1', {
    onEufyEvent: () => void calls.push('event'),
    onEufyCapabilities: () => void calls.push('capabilities'),
    onEufyState: () => void calls.push('state'),
    onEufyAvailability: () => void calls.push('availability'),
    onEufyMap: () => void calls.push('map'),
    onEufyMapFrame: () => void calls.push('mapFrame'),
    onEufyBizMessage: () => void calls.push('biz'),
  });
  registry.attach(client);

  client.fire('event', { deviceSn: 'SN-1' });
  client.fire('deviceCapabilities', { deviceSn: 'SN-1' });
  client.fire('deviceState', { sn: 'SN-1' });
  client.fire('availability', { deviceSn: 'SN-1' });
  client.fire('map', { deviceSn: 'SN-1', map: {} });
  client.fire('mapFrame', { deviceSn: 'SN-1', frame: {} });
  client.fire('message', { deviceSn: 'SN-1', topic: 'biz/eufy_home/T2000/SN-1/res', raw: {} });
  // Only the biz/…/res topic is routed: every other raw MQTT message is not this handler's.
  client.fire('message', { deviceSn: 'SN-1', topic: 'cmd/eufy_home/T2000/SN-1/res', raw: {} });
  client.fire('message', { deviceSn: 'SN-1', topic: 'biz/eufy_home/T2000/SN-1/req', raw: {} });
  assert.deepEqual(calls, ['event', 'capabilities', 'state', 'availability', 'map', 'mapFrame', 'biz']);
});

test('a device without a given handler is skipped rather than crashing', () => {
  const app = recorder();
  const registry = new Registry(app);
  const client = fakeClient();
  registry.register('SN-1', {}); // implements nothing
  registry.attach(client);

  client.fire('event', { deviceSn: 'SN-1' });
  assert.deepEqual(app.errors, []);
});

test('a handler that throws is reported, and does not break the registry', () => {
  const app = recorder();
  const registry = new Registry(app);
  const client = fakeClient();
  const after: unknown[] = [];
  registry.register('BAD', { onEufyEvent: () => { throw new Error('boom'); } });
  registry.register('GOOD', { onEufyEvent: (e) => void after.push(e) });
  registry.attach(client);

  client.fire('event', { deviceSn: 'BAD' });
  client.fire('event', { deviceSn: 'GOOD' });
  assert.equal(app.errors.length, 1);
  assert.equal(after.length, 1, 'a later device still receives its events');
});

test('a handler that rejects is caught — an unhandled rejection is fatal on Homey', async () => {
  const app = recorder();
  const registry = new Registry(app);
  const client = fakeClient();
  registry.register('SN-1', { onEufyEvent: async () => { throw new Error('async boom'); } });
  registry.attach(client);

  client.fire('event', { deviceSn: 'SN-1' });
  await new Promise((r) => setImmediate(r));
  assert.equal(app.errors.length, 1);
});

test('re-attaching after a re-login does not double up listeners', () => {
  // The whole reason the subscription is centralised: a second login must not deliver every event
  // twice.
  const registry = new Registry(recorder());
  const client = fakeClient();
  const seen: unknown[] = [];
  registry.register('SN-1', { onEufyEvent: (e) => void seen.push(e) });

  registry.attach(client);
  registry.attach(client);
  // Nine kinds: event, push, deviceCapabilities, deviceState, availability, map, mapFrame,
  // commandUnconfirmed, message.
  assert.equal(client.listenerCount(), 9, 'one listener per event kind, not two');

  client.fire('event', { deviceSn: 'SN-1' });
  assert.equal(seen.length, 1);
});

test('detaching stops delivery', () => {
  const registry = new Registry(recorder());
  const client = fakeClient();
  const seen: unknown[] = [];
  registry.register('SN-1', { onEufyEvent: (e) => void seen.push(e) });
  registry.attach(client);
  registry.detach();

  client.fire('event', { deviceSn: 'SN-1' });
  assert.equal(seen.length, 0);
  assert.equal(client.listenerCount(), 0);
});

test('an unregistered device stops receiving events', () => {
  const registry = new Registry(recorder());
  const client = fakeClient();
  const seen: unknown[] = [];
  const device: EufyEventTarget = { onEufyEvent: (e) => void seen.push(e) };
  registry.register('SN-1', device);
  registry.attach(client);
  registry.unregister('SN-1');

  client.fire('event', { deviceSn: 'SN-1' });
  assert.equal(seen.length, 0);
  assert.equal(registry.get('SN-1'), undefined);
});

test('a push is delivered to the device before the events decoded from it', () => {
  const seen: string[] = [];
  const app = { log() {}, error() {} };
  const registry = new Registry(app);
  registry.register('T8000P0000000000', {
    onEufyPush: () => void seen.push('push'),
    onEufyEvent: () => void seen.push('event'),
  });

  const listeners = new Map<string, (payload: unknown) => void>();
  registry.attach({
    on: (name: string, fn: (payload: unknown) => void) => listeners.set(name, fn),
    off: () => {},
  });

  // The order the SDK emits in: `push`, then every semantic event decoded from that same message.
  listeners.get('push')?.({ deviceSn: 'T8000P0000000000', payload: { person_id: 12 } });
  listeners.get('event')?.({ deviceSn: 'T8000P0000000000', eventName: 'personDetected' });
  assert.deepEqual(seen, ['push', 'event']);

  registry.detach();
});

test('a write the device never confirmed reaches the device it was sent to', () => {
  const registry = new Registry(recorder());
  const client = fakeClient();
  const seen: unknown[] = [];
  registry.register('SN-1', { onEufyUnconfirmed: (u) => void seen.push(u) });
  registry.attach(client);

  const info = { sn: 'SN-1', property: 'armingMode', param: 1224, expected: 0, observed: 1, timeoutMs: 20000 };
  client.fire('commandUnconfirmed', info);
  assert.deepEqual(seen, [info]);
});

test('a push logs the field names of every level once per shape, and never a value', () => {
  const lines: string[] = [];
  const registry = new Registry({ log: (...args) => void lines.push(args.join(' ')), error() {} });
  const client = fakeClient();
  registry.attach(client);
  const push = (eventType: number, detail: object) =>
    client.fire('push', {
      deviceSn: 'T8214P0000000000',
      eventType,
      raw: { payload: { title: 'Front door', content: 'Alex', payload: JSON.stringify(detail) } },
    });

  push(3102, { name: 'Secret', event_type: 3102 });
  push(3102, { name: 'Other', event_type: 3102 });
  push(3102, { name: 'Secret', event_type: 3102, nick_name: 'Alex' });
  client.fire('push', { eventType: 1, raw: { payload: 'not json' } });
  client.fire('push', null);

  const fields = lines.filter((line) => line.includes('fields:'));
  assert.deepEqual(fields.slice(0, 2), [
    '[push] eventType=3102 T8214 fields: content, payload, title > event_type, name',
    '[push] eventType=3102 T8214 fields: content, payload, title > event_type, name, nick_name',
  ]);
  assert.equal(fields.length, 4);
  assert.doesNotMatch(lines.join(), /Alex|Secret|Front door|P0000000000/);
});

test('a push without an event type logs its kind and the form of its payload, and no content or id', () => {
  const lines: string[] = [];
  const registry = new Registry({ log: (...args) => void lines.push(args.join(' ')), error() {} });
  const client = fakeClient();
  registry.attach(client);
  const push = (envelope: object) =>
    client.fire('push', { deviceSn: 'T8223P0000000000', raw: { payload: { title: 'Front door', ...envelope } } });

  push({ type: '96', biz_type: 'security', origin: 'T8223P0000000000', channel_id: 'doorbell_ring', payload: 'Alex' });
  push({ type: '96', channel_id: '1234567890123', payload: 'Alex\uFFFD' });
  push({ payload: '' });

  const kinds = lines.filter((line) => line.includes('kind:')).map((line) => line.split(' kind: ')[1]);
  assert.deepEqual(kinds, [
    'type=96, biz_type=security, origin=<16 chars>, channel_id=doorbell_ring, payload=text, 4 chars',
    'type=96, channel_id=<13 chars>, payload=text, 5 chars, not UTF-8',
    'payload=text, 0 chars',
  ]);
  assert.doesNotMatch(lines.join(), /Alex|Front door|P0000000000/);
});

test('an alarm or guard mode push logs its type and mode, and no other push does', () => {
  const app = recorder();
  const registry = new Registry(app);
  const client = fakeClient();
  registry.attach(client);
  const push = (eventType: number, payload: Record<string, unknown>): void =>
    client.fire('push', { deviceSn: 'T8010P0000000000', eventType, payload });

  push(10, { type: 15, mode: 0, user_name: 'Alex' });
  push(9, { mode: 3 });
  push(3102, { type: 1, mode: 2 });

  const lines = app.logs.map(String).filter((line) => !line.includes('fields:'));
  assert.deepEqual(lines, [
    '[push] eventType=10 T8010 not paired type=15 mode=0',
    '[push] eventType=9 T8010 not paired mode=3',
    '[push] eventType=3102 T8010 not paired',
  ]);
});
