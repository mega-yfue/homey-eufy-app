import { test } from 'vitest';
import assert from 'node:assert/strict';
import {
  capabilitiesFor,
  capabilityDiff,
  customIdFor,
  isTileHidden,
  LOW_BATTERY_PERCENT,
  resolveRead,
  shapeOf,
  STANDARD,
  TILE_HIDDEN,
  WITHHELD,
} from '../lib/capability-map.js';

const read = (property, over = {}) => ({ property, type: 'number', writable: false, ...over });

test('a mapped property becomes its standard Homey capability', () => {
  const r = resolveRead('battery', read('battery'));
  assert.equal(r.id, 'measure_battery');
  assert.equal(r.standard, true);
});

test('an unmapped property becomes a namespaced custom capability', () => {
  const r = resolveRead('camera', read('nightVision', { type: 'enum', writable: true }));
  assert.equal(r.id, 'eufy_camera_nightvision');
  assert.equal(r.standard, false);
});

test('custom ids are safe Homey identifiers', () => {
  assert.match(customIdFor('vacuum_clean', 'lifetimeCleanArea'), /^[a-z0-9_]+$/);
  assert.equal(customIdFor('vacuum_clean', 'lifetimeCleanArea'), 'eufy_vacuum_clean_lifetimecleanarea');
});

test('the SDK decides writability, not the mapping table', () => {
  // `camera.enabled` is modelled as writable in the table, but the SDK says this unit cannot be
  // written. A control that silently does nothing must not reach the user.
  const r = resolveRead('camera', read('enabled', { type: 'bool', writable: false }));
  assert.equal(r.id, 'onoff');
  assert.equal(r.writable, false);
});

test('brightness is converted between eufy percent and Homey 0..1', () => {
  // A bulb's, specifically. A camera spotlight's brightness is NOT `dim` — see
  // test/standard-collisions.test.ts for why the thing `onoff` switches decides that.
  const r = resolveRead('smart_light', read('lightBrightness', { writable: true }));
  assert.equal(r.id, 'dim');
  assert.equal(r.read(60), 0.6);
  assert.equal(r.write(0.6), 60);
});

test('brightness conversion clamps out-of-range values instead of passing them through', () => {
  const r = resolveRead('smart_light', read('lightBrightness', { writable: true }));
  assert.equal(r.read(140), 1);
  assert.equal(r.read(-10), 0);
  assert.equal(r.write(1.5), 100);
});

test('a camera spotlight gets a control of its own, not the camera’s on/off', () => {
  // A Floodlight Cam carries both `camera` and `light`, so the spotlight must not claim `onoff`.
  assert.equal(resolveRead('camera', read('enabled', { writable: true }))?.id, 'onoff');
  assert.equal(resolveRead('light', read('light', { type: 'bool', writable: true }))?.id, 'eufy_light_light');
  assert.equal(resolveRead('light', read('brightness', { writable: true }))?.id, 'eufy_light_brightness');
});

test('microphone-on is inverted into Homey volume_mute', () => {
  const r = resolveRead('audio', read('microphone', { type: 'bool', writable: true }));
  assert.equal(r.id, 'volume_mute');
  assert.equal(r.read(true), false, 'mic on means not muted');
  assert.equal(r.write(true), false, 'muting means mic off');
});

test('guard modes with no Homey equivalent leave homealarm_state alone', () => {
  const r = resolveRead('arming', read('armingMode', { type: 'enum', writable: true }));
  assert.equal(r.read(0), 'armed');
  assert.equal(r.read(1), 'partially_armed');
  assert.equal(r.read(63), 'disarmed');
  // schedule / geofence have no Homey equivalent; flattening them would report a wrong state.
  assert.equal(r.read(2), undefined);
  assert.equal(r.read(47), undefined);
});

test('a property whose type cannot be rendered is skipped, not guessed', () => {
  assert.equal(shapeOf({ type: 'blob', writable: false }), null);
  const out = capabilitiesFor({ details: [{ capability: 'x', reads: [read('weird', { type: 'blob' })] }] });
  assert.deepEqual(out.capabilities, []);
  assert.deepEqual(out.skipped, ['x.weird']);
});

test('two properties mapping to one Homey capability keep the first, not both', () => {
  const out = capabilitiesFor({
    details: [
      { capability: 'battery', reads: [read('battery')] },
      { capability: 'lock', reads: [read('battery')] },
    ],
  });
  // `measure_battery` appears once (first-wins), with the derived low-battery alarm beside it.
  assert.deepEqual(out.capabilities, ['measure_battery', 'alarm_battery']);
  assert.equal(out.bindings.get('measure_battery').capability, 'battery');
});

test('bindings record where each capability came from', () => {
  const out = capabilitiesFor({ details: [{ capability: 'contact', reads: [read('contact', { type: 'bool' })] }] });
  const b = out.bindings.get('alarm_contact');
  assert.equal(b.capability, 'contact');
  assert.equal(b.property, 'contact');
});

test('an empty manifest yields no capabilities rather than throwing', () => {
  assert.deepEqual(capabilitiesFor({}).capabilities, []);
  assert.deepEqual(capabilitiesFor({ details: [] }).capabilities, []);
});

test('every standard mapping targets a real Homey system capability', async () => {
  const { Device } = await import('homey-lib');
  const known = Device.getCapabilities();
  for (const [key, entry] of Object.entries(STANDARD)) {
    assert.ok(known[entry.id], `${key} → "${entry.id}" is not a Homey system capability`);
  }
});

test('every standard mapping that declares a write targets a setable capability', async () => {
  const { Device } = await import('homey-lib');
  const known = Device.getCapabilities();
  for (const [key, entry] of Object.entries(STANDARD)) {
    if (!entry.writable) continue;
    assert.ok(known[entry.id].setable, `${key} → "${entry.id}" is not setable in Homey`);
  }
});

test('an enum is handed to Homey as a string, because that is what the option ids are', () => {
  // Found on real hardware: the SDK coerces an enum to a NUMBER, while a generated Homey enum
  // capability declares its ids as STRINGS (they are JSON object keys). setCapabilityValue(id, 0)
  // against ids of "0"/"1" is rejected, and the only symptom was a dropdown that never filled in.
  const r = resolveRead('battery', {
    property: 'powerSource', type: 'enum', writable: true, values: [0, 1],
  });
  assert.equal(r?.id, 'eufy_battery_powersource');
  assert.equal(r?.read?.(0 as never), '0');
  assert.equal(r?.read?.(1 as never), '1');
});

test('an enum written from Homey goes back to the SDK as a number', () => {
  const r = resolveRead('battery', {
    property: 'powerSource', type: 'enum', writable: true, values: [0, 1],
  });
  assert.equal(r?.write?.('1' as never), 1);
  assert.equal(typeof r?.write?.('1' as never), 'number');
});

test('an enum whose domain is genuinely textual stays textual', () => {
  const r = resolveRead('x', { property: 'mode', type: 'enum', writable: true, values: ['eco', 'max'] });
  assert.equal(r?.write?.('eco' as never), 'eco');
});

test('an enum with no declared domain assumes the SDK’s numeric coercion', () => {
  const r = resolveRead('x', { property: 'mode', type: 'enum', writable: true });
  assert.equal(r?.write?.('2' as never), 2);
});

test('an absent enum value leaves the capability alone rather than writing "undefined"', () => {
  const r = resolveRead('battery', { property: 'powerSource', type: 'enum', writable: true });
  assert.equal(r?.read?.(undefined as never), undefined);
  assert.equal(r?.read?.(null as never), undefined);
});

test('a number that is not numeric is dropped, not pushed at Homey', () => {
  // The SDK keeps a non-numeric wire value as its raw string rather than lie-casting to NaN, so a
  // misreporting device would otherwise hand Homey a string for a number capability.
  const r = resolveRead('battery', { property: 'solarIntensity', type: 'number', writable: false });
  assert.equal(r?.read?.(42 as never), 42);
  assert.equal(r?.read?.('42' as never), 42);
  assert.equal(r?.read?.('not-a-number' as never), undefined);
});

test('standard mappings keep their own conversion — this does not override them', () => {
  const dim = resolveRead('smart_light', { property: 'lightBrightness', type: 'number', writable: true });
  assert.equal(dim?.read?.(60 as never), 0.6, 'percent → 0..1 must survive');
});

test('a device that reports nothing yet yields nothing — and is not an error', () => {
  // This is the vacuum-at-startup case. Reads are evidence-gated, so a device whose state lives only
  // on its realtime wire resolves with an empty manifest until its first report lands. Callers must
  // treat that as "not yet", which is why refresh re-checks rather than trusting the first answer.
  const out = capabilitiesFor({ details: [{ capability: 'vacuum_clean', reads: [] }] });
  assert.deepEqual(out.capabilities, []);
  assert.deepEqual(out.skipped, []);
});

test('the same device yields its capabilities once the reports arrive', () => {
  const out = capabilitiesFor({
    details: [
      {
        capability: 'vacuum_clean',
        reads: [
          { property: 'battery', type: 'number', writable: false },
          { property: 'activity', type: 'string', writable: false },
          { property: 'power', type: 'bool', writable: true },
        ],
      },
    ],
  });
  assert.ok(out.capabilities.includes('measure_battery'));
  assert.ok(out.capabilities.includes('vacuumcleaner_state'));
  // The power switch is a control of its own, not `onoff` — beside the state picker an `onoff` reads
  // as start/stop, and the SDK is explicit that `power` is not a way to start a job.
  assert.ok(out.capabilities.includes('eufy_vacuum_clean_power'));
  assert.ok(!out.capabilities.includes('onoff'));
});

test('a config blob typed as a string is dropped, not pushed at a text capability', () => {
  // Real hardware: `doorbell.notificationMode` is typed `string` because the device reports the
  // config WHOLE and nothing decodes it — but a param declared JSON-encoded is STORED as a decoded
  // object, so Homey rejected it on every refresh, on every doorbell, forever.
  const r = resolveRead('doorbell', { property: 'notificationMode', type: 'string', writable: false })!;
  assert.equal(r.id, 'eufy_doorbell_notificationmode');
  assert.equal(r.read?.({ notification_style: 2 } as never), undefined, 'an object has no honest text form');
  assert.equal(r.read?.([1, 2] as never), undefined);
});

test('a primitive reported where a string was declared still gets through', () => {
  // Dropping everything non-string would lose a firmware number or a flag reported as one — those
  // have an honest text form, which is the whole difference from a structure.
  const r = resolveRead('doorbell', { property: 'notificationMode', type: 'string', writable: false })!;
  assert.equal(r.read?.(42 as never), '42');
  assert.equal(r.read?.(true as never), 'true');
  assert.equal(r.read?.('already text' as never), 'already text');
});

test('a setting is withheld from the tile, at both the read and the write-only pass', () => {
  // The raw settings withheld from the device entirely — no control, no Flow card. Pinned so a
  // regenerate cannot quietly bring one back, and so removing one is a deliberate edit here rather
  // than a side effect somewhere else. (Toggle SETTINGS kept off the tile but on the device — with
  // their Flow cards — live in TILE_HIDDEN, asserted separately below.)
  assert.deepEqual(
    [...WITHHELD].sort(),
    [
      'battery.recordDuration',
      'battery.recordInterval',
      'battery.workingMode',
      'camera.imageFlipped',
      'camera.privacy',
      'light.colorTemp',
      'light.spotlightEnabled',
      'lock.locked',
      'motion.aiDetectType',
      'person_detection.personDetected',
      'ptz.panAngle',
      'ptz.rotationSpeed',
      'ptz.tiltAngle',
    ],
  );

  // A readable one: resolveRead refuses it, so no capability and no binding.
  assert.equal(
    resolveRead('camera', { accessor: 'imageFlipped', property: 'imageFlipped', type: 'bool', writable: true }),
    null,
  );

  // A write-only one: the other pass, which reads members rather than reads.
  const manifest = {
    details: [
      {
        capability: 'light',
        reads: [{ accessor: 'imageFlipped', property: 'imageFlipped', type: 'bool', writable: true }],
        actions: [{ name: 'setEnabled' }, { name: 'setColorTemp' }],
      },
    ],
  };
  const { capabilities, skipped } = capabilitiesFor(manifest as never);
  assert.equal(capabilities.includes('eufy_light_spotlightenabled'), false);
  assert.equal(capabilities.includes('eufy_light_colortemp'), false);
  // Withholding is a decision, not a failure — it must not show up as something to go and fix.
  assert.deepEqual(skipped, []);
});

test('a tile-hidden toggle keeps its capability and binding — only its tile button goes', () => {
  // The eleven kept off the tile but on the device, so their Flow cards still operate them. Pinned
  // for the same reason WITHHELD is: a regenerate must not quietly move one between the two sets.
  assert.deepEqual(
    [...TILE_HIDDEN].sort(),
    [
      'audio.audioRecording',
      'audio.speaker',
      'battery.recordAutoStop',
      'camera.antiTheftDetection',
      'doorbell.mechanicalChimeSwitch',
      'doorbell.wdrSwitch',
      'locate.locating',
      'motion.humanOnlyAtNight',
      'motion.loiteringDetection',
      'motion.motionDetection',
      'motion.testMode',
    ],
  );

  // The two sets are disjoint: a property is removed OR hidden, never described as both.
  for (const key of TILE_HIDDEN) assert.ok(!WITHHELD.has(key), `${key} is in both WITHHELD and TILE_HIDDEN`);

  // Unlike a withheld read, a tile-hidden one still resolves to a writable custom capability, so the
  // device carries it and registers a write listener the Flow action rides.
  const r = resolveRead('motion', {
    accessor: 'motionDetection',
    property: 'motionDetection',
    type: 'bool',
    writable: true,
  })!;
  assert.equal(r.id, 'eufy_motion_motiondetection');
  assert.equal(r.writable, true);
  assert.ok(isTileHidden('motion', 'motionDetection'));
});

test('a battery level also gives a low-battery alarm, derived and self-clearing', () => {
  const { capabilities, bindings } = capabilitiesFor({
    details: [{ capability: 'battery', reads: [{ property: 'battery', type: 'number', writable: false }] }],
  } as never);
  assert.ok(capabilities.includes('measure_battery'));
  assert.ok(capabilities.includes('alarm_battery'), 'a battery level yields a low-battery alarm');

  const derive = bindings.get('measure_battery')!.derive!;
  assert.equal(derive.id, 'alarm_battery');
  assert.equal(derive.from(LOW_BATTERY_PERCENT), true, 'at the threshold reads low');
  assert.equal(derive.from(LOW_BATTERY_PERCENT - 5), true);
  assert.equal(derive.from(80), false, 'a healthy level is not an alarm');
});

test('a device with its own low-battery flag is not given a derived one', () => {
  // A keypad reports `batteryLow` directly → alarm_battery. That reading is authoritative, so the
  // level beside it must not also drive the same alarm.
  const { capabilities, bindings } = capabilitiesFor({
    details: [
      { capability: 'keypad', reads: [{ property: 'batteryLow', type: 'bool', writable: false }] },
      { capability: 'battery', reads: [{ property: 'battery', type: 'number', writable: false }] },
    ],
  } as never);
  assert.equal(capabilities.filter((c) => c === 'alarm_battery').length, 1, 'exactly one alarm_battery');
  assert.equal(bindings.get('measure_battery')?.derive, undefined, 'the level does not also drive it');
});

test('a device with no battery at all gets no low-battery alarm', () => {
  const { capabilities } = capabilitiesFor({
    details: [{ capability: 'contact', reads: [{ property: 'contact', type: 'bool', writable: false }] }],
  } as never);
  assert.ok(!capabilities.includes('alarm_battery'));
});

test('a lock gets `locked` from its verbs, driven by the event, not the guessed read', () => {
  const { capabilities, bindings } = capabilitiesFor({
    details: [
      {
        capability: 'lock',
        // The guessed `locked` read may or may not be installed; either way it must not bind.
        reads: [{ accessor: 'locked', property: 'locked', type: 'bool', writable: true }],
        actions: [{ name: 'lock', args: [] }, { name: 'unlock', args: [] }],
      },
    ],
  } as never);

  assert.ok(capabilities.includes('locked'), 'the lock verbs install the locked capability');
  const b = bindings.get('locked')!;
  assert.equal(b.writable, true);
  assert.equal(b.command?.('true', undefined), 'lock', 'true → lock');
  assert.equal(b.command?.('false', undefined), 'unlock', 'false → unlock');
  // The read is withheld, so nothing binds it as a property (no setProperty write path).
  assert.equal(b.property, 'locked');
});

test('a colour-capable light gets hue and saturation from its setColor verb', () => {
  const { capabilities, bindings } = capabilitiesFor({
    details: [
      {
        capability: 'smart_light',
        reads: [{ property: 'lightPower', type: 'bool', writable: true }],
        actions: [{ name: 'setColor', args: [] }],
      },
    ],
  } as never);
  assert.ok(capabilities.includes('light_hue'));
  assert.ok(capabilities.includes('light_saturation'));
  assert.equal(bindings.get('light_hue')?.color, true);
  assert.equal(bindings.get('light_saturation')?.writable, true);
});

test('a light without setColor gets no colour capabilities', () => {
  const { capabilities } = capabilitiesFor({
    details: [{ capability: 'smart_light', reads: [{ property: 'lightPower', type: 'bool', writable: true }], actions: [] }],
  } as never);
  assert.ok(!capabilities.includes('light_hue'));
  assert.ok(!capabilities.includes('light_saturation'));
});

test('a lock with no usable verbs gets no locked control', () => {
  const { capabilities } = capabilitiesFor({
    details: [{ capability: 'lock', reads: [], actions: [{ name: 'lock', args: [] }] }],
  } as never);
  assert.ok(!capabilities.includes('locked'), 'both lock and unlock are required');
});

test('a device that emits detections gets a capability for each, with no binding behind it', () => {
  const manifest = {
    details: [
      {
        capability: 'motion',
        reads: [],
        actions: [],
        events: ['motion', 'petDetection', 'batteryLevel'],
      },
    ],
  };
  const { capabilities, bindings } = capabilitiesFor(manifest as never);
  assert.deepEqual(capabilities, ['alarm_motion', 'eufy_detect_pet']);
  // No binding: there is no property to publish from, and `refresh()` must not clear what the latch
  // is holding. See lib/detection.ts.
  assert.equal(bindings.size, 0);
});

test('a withheld capability keeps its definition, so a device carrying one can shed it', async () => {
  // The migration trap: Homey validates a device's WHOLE capability array on every add and every
  // remove, so an id the app no longer defines fails all of them — including the removeCapability
  // that would clear it. Deleting these files stranded every paired camera until they came back.
  const { existsSync } = await import('node:fs');
  const { join, dirname } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const dir = join(dirname(fileURLToPath(import.meta.url)), '..', '.homeycompose', 'capabilities');

  for (const key of WITHHELD) {
    // A withheld property that maps to a STANDARD Homey capability (`lock.locked` → `locked`) has no
    // custom definition file to keep — Homey defines it, and the generator never emits one. The
    // migration trap is only about the app's OWN generated capabilities.
    if (STANDARD[key]) continue;
    const [capability, property] = key.split('.');
    const file = join(dir, `${customIdFor(capability, property)}.json`);
    assert.ok(existsSync(file), `${key} must keep its definition for devices that still carry it`);
  }
});

test('and is still never given to a device', () => {
  const manifest = {
    details: [
      {
        capability: 'motion',
        reads: [{ accessor: 'aiDetectType', property: 'aiDetectType', type: 'number', writable: true }],
        actions: [],
      },
    ],
  };
  const { capabilities } = capabilitiesFor(manifest as never);
  assert.deepEqual(capabilities, []);
});

test('a latched detection capability settles, rather than looking missing on every refresh', () => {
  // The regression this pins: `syncCapabilities` compared the wanted set against `bindings`, and a
  // detection alarm has a capability with NO binding — it is fed by events, not published from a
  // property. So every refresh saw eleven capabilities "missing", logged a change, and called a
  // reconcile that correctly found nothing to do. The comparison has to be against what the DEVICE
  // carries.
  const manifest = {
    details: [
      {
        capability: 'motion',
        reads: [],
        actions: [],
        events: ['motion', 'petDetection'],
      },
    ],
  };
  const { capabilities, bindings } = capabilitiesFor(manifest as never);
  assert.deepEqual(capabilities, ['alarm_motion', 'eufy_detect_pet']);
  assert.equal(bindings.size, 0);

  // What the device carries once the adds have landed — this is what must compare equal.
  assert.deepEqual(capabilityDiff(capabilities, capabilities), { add: [], remove: [] });
  // And what the old comparison did: bindings vs wanted, which never converges.
  assert.deepEqual(capabilityDiff(bindings.keys(), capabilities), {
    add: ['alarm_motion', 'eufy_detect_pet'],
    remove: [],
  });
});
