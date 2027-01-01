import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CAPABILITY_MODULES } from '@mega-yfue/eufy-sdk';
import {
  PRODUCT_OPTIONS,
  productVariants,
  catalogRefusedInstalled,
  resumeUnseenWindow,
  unseenWindowToStore,
  UNSEEN_AFTER_MS,
  productVariantId,
  awaitedWrites,
  capabilitiesFor,
  capabilityDiff,
  customIdFor,
  localTime,
  domainKey,
  domainVariantId,
  domainVariants,
  supersededVariants,
  withheldInstalled,
  variantBaseOf,
  variantIdFor,
  effectLabels,
  hasWriteRoute,
  installedDomain,
  isOfferedOnTile,
  isTileHidden,
  CATALOG_SEED,
  LOOKUPS,
  LOOKUP_SHAPE,
  NO_CATALOG_ENTRY,
  LOW_BATTERY_PERCENT,
  readValue,
  resolveRead,
  ownedProperties,
  shapeOf,
  PTZ_CAPABILITY,
  STANDALONE_CAPABILITY,
  CARD_MARKERS,
  SNAPSHOT_CAPABILITY,
  hostRefusedInstalled,
  STANDARD,
  TILE_HIDDEN,
  TILE_SCOPED,
  WITHHELD,
} from '../lib/capability-map.js';
import { CATALOG_GATED } from '../lib/product-options.generated.js';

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

test('the guard mode resolves to this app\u2019s own capability, not homealarm_state', () => {
  // It used to map onto Homey's three-state alarm capability, with the other six modes reachable only
  // through the generated one beside it. Two controls for one thing, and the standard one could reach a
  // third of the modes — worth it only while eufy's other six could not be written at all. All nine are
  // settable now, so the generated capability is the whole surface.
  const r = resolveRead('arming', read('armingMode', { type: 'enum', writable: true, values: [0, 1, 2, 63] }));
  assert.equal(r.id, 'eufy_arming_armingmode');
  assert.equal(r.standard, false);
  assert.equal(r.writable, true);
  // A picker's option ids are STRINGS and the SDK stores the wire integer, so the coercion is what makes
  // the row fill in at all — the failure this generated capability exists to prevent.
  assert.equal(r.read!(2 as never), '2');
  assert.equal(r.write!('2' as never), 2);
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

test('a robot vacuum keeps the readings someone checks and drops the rest', () => {
  const read = (property: string, type = 'number') => ({ property, type, writable: false });
  const out = capabilitiesFor(
    {
      details: [
        {
          capability: 'vacuum_clean',
          reads: [
            read('battery'),
            read('errorCode'),
            read('sideBrushHours'),
            read('lifetimeCleanCount'),
            read('childLock', 'bool'),
            read('voicePack'),
            read('mapLayers'),
            read('wifiSignal'),
            read('scraperHours'),
            read('triggerSource', 'string'),
          ],
        },
        { capability: 'vacuum_dock', reads: [read('dockState', 'string'), read('dockFirmwareVersion', 'string')] },
      ],
    },
    'vacuum',
  );
  for (const kept of [
    'measure_battery',
    'eufy_vacuum_clean_errorcode',
    'eufy_vacuum_clean_sidebrushhours',
    'eufy_vacuum_clean_lifetimecleancount',
    'eufy_vacuum_clean_childlock',
    'eufy_vacuum_dock_dockstate',
  ]) {
    assert.ok(out.capabilities.includes(kept), kept);
  }
  for (const dropped of [
    'eufy_vacuum_clean_voicepack',
    'eufy_vacuum_clean_maplayers',
    'eufy_vacuum_clean_wifisignal',
    'eufy_vacuum_clean_scraperhours',
    'eufy_vacuum_clean_triggersource',
    'eufy_vacuum_dock_dockfirmwareversion',
  ]) {
    assert.ok(!out.capabilities.includes(dropped), dropped);
  }
  // Withheld on purpose, so not reported as an unmapped read.
  assert.deepEqual(out.skipped, []);
});

test('a robot paired before a reading was withheld has that row taken off', () => {
  const installed = [
    'vacuumcleaner_state',
    'measure_battery',
    'eufy_vacuum_clean_childlock',
    'eufy_vacuum_clean_voicepack',
    'eufy_vacuum_clean_maplayers',
    'eufy_vacuum_dock_dockfirmwareversion',
  ];
  // A thin cold-start pass: only the battery has arrived. Absence still removes nothing that is not
  // withheld — child lock stays — while the withheld rows go regardless of what the pass described.
  assert.deepEqual(withheldInstalled(installed, ['measure_battery']), [
    'eufy_vacuum_clean_voicepack',
    'eufy_vacuum_clean_maplayers',
    'eufy_vacuum_dock_dockfirmwareversion',
  ]);
  // An id the pass wants is never named, whatever the table says.
  assert.deepEqual(withheldInstalled(['eufy_vacuum_clean_voicepack'], ['eufy_vacuum_clean_voicepack']), []);
});

test('both clean lines title the same robot readings alike', () => {
  for (const [legacy, newer] of [
    ['eufy_vacuum_clean_workstatus', 'eufy_vacuum_clean_activity'],
    ['eufy_vacuum_clean_cleaningstrength', 'eufy_suction_suction'],
    ['eufy_vacuum_clean_mopwater', 'eufy_vacuum_clean_moplevel'],
    ['eufy_vacuum_clean_loudness', 'eufy_vacuum_clean_volume'],
  ] as const) {
    const title = (id: string) =>
      JSON.parse(readFileSync(`.homeycompose/capabilities/${id}.json`, 'utf8')).title as Record<string, string>;
    assert.deepEqual(title(legacy), title(newer), `${legacy} vs ${newer}`);
  }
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
      'locate.locating',
      'lock.locked',
      'motion.aiDetectType',
      'ptz.panAngle',
      'ptz.rotationSpeed',
      'ptz.tiltAngle',
      'rtsp.rtspStream',
      'rtsp.rtspUrl',
      'smart_light.lightEffectId',
      'smart_sock.chargeCode',
      'smart_sock.movementCode',
      'smart_sock.movementValue',
      'smart_sock.sleepDurationRaw',
      'smart_sock.sleepState',
      'smart_sock.wearCode',
      'smart_sock.wearThreshold',
      'smart_sock.wearValue',
      'vacuum_clean.activeScheduleCount',
      'vacuum_clean.carpetStrategy',
      'vacuum_clean.cleanExtent',
      'vacuum_clean.cleanStrategyVersion',
      'vacuum_clean.cleanTimes',
      'vacuum_clean.cruiseContinue',
      'vacuum_clean.deepMopCorner',
      'vacuum_clean.defaultVoicePack',
      'vacuum_clean.dirtyWaterFilterHours',
      'vacuum_clean.dirtyWaterTankHours',
      'vacuum_clean.doNotDisturbActive',
      'vacuum_clean.doNotDisturbEnd',
      'vacuum_clean.doNotDisturbStart',
      'vacuum_clean.dustFullRemindMinutes',
      'vacuum_clean.hardwareVersion',
      'vacuum_clean.hasValidMap',
      'vacuum_clean.livePhoto',
      'vacuum_clean.macAddress',
      'vacuum_clean.mapLayers',
      'vacuum_clean.mopCornerClean',
      'vacuum_clean.multiMap',
      'vacuum_clean.poopAvoidance',
      'vacuum_clean.resumeClean',
      'vacuum_clean.robDirtyWaterBasinHours',
      'vacuum_clean.rssi',
      'vacuum_clean.sceneCount',
      'vacuum_clean.scheduleCount',
      'vacuum_clean.scraperHours',
      'vacuum_clean.sensorHours',
      'vacuum_clean.smartFollow',
      'vacuum_clean.smartMode',
      'vacuum_clean.staFilterTrayHours',
      'vacuum_clean.suggestRestricted',
      'vacuum_clean.triggerSource',
      'vacuum_clean.usableSceneCount',
      'vacuum_clean.voicePack',
      'vacuum_clean.voicePackState',
      'vacuum_clean.voicePackVersion',
      'vacuum_clean.waterLevelSwitch',
      'vacuum_clean.wifiIp',
      'vacuum_clean.wifiSignal',
      'vacuum_clean.wifiSsid',
      'vacuum_dock.dockFirmwareVersion',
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
  // The twelve kept off the tile but on the device, so their Flow cards still operate them. Pinned
  // for the same reason WITHHELD is: a regenerate must not quietly move one between the two sets.
  assert.deepEqual(
    [...TILE_HIDDEN].sort(),
    [
      'audio.audioRecording',
      'audio.speaker',
      'battery.recordAutoStop',
      'camera.antiTheftDetection',
      'contact.alarmSoundType',
      'contact.alarmVolume',
      'doorbell.mechanicalChimeSwitch',
      'doorbell.wdrSwitch',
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

test("a keypad's charging read is Homey's battery_charging_state, with its built-in Flow cards", () => {
  // The standard capability brings the "charging state changed" trigger and "charging state is"
  // condition, so the flow generator cards nothing for it; this pins that the keypad installs it.
  const { capabilities, bindings } = capabilitiesFor({
    details: [{ capability: 'keypad', reads: [{ property: 'charging', type: 'bool', writable: false }] }],
  } as never);
  assert.ok(capabilities.includes('battery_charging_state'));
  const b = bindings.get('battery_charging_state')!;
  assert.equal(b.standard, true);
  assert.equal(b.capability, 'keypad');
  assert.equal(b.read!(true as never), 'charging');
  assert.equal(b.read!(false as never), 'discharging');
});

test('a last-seen instant is published as a local time, not as unix seconds', () => {
  const read = CAPABILITY_MODULES.link.properties.find((p) => p.name === 'lastSeen')!;
  const { bindings } = capabilitiesFor({
    details: [{ capability: 'link', reads: [{ property: 'lastSeen', type: read.type, kind: read.kind, writable: false }] }],
  } as never);
  assert.equal(bindings.get('eufy_link_lastseen')!.timestamp, true);
  assert.equal(shapeOf(read as never)!.type, 'string');
  assert.equal(localTime(1791721465, 'nl', 'Europe/Amsterdam'), '11 okt 2026, 14:24');
  assert.equal(localTime('1791721465', 'nl', 'UTC'), '11 okt 2026, 12:24');
  for (const none of [undefined, null, 0, 'x', 1e18]) assert.equal(localTime(none, 'nl', 'UTC'), undefined);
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
  // `args` is UNSTATED, which is the shape the SDK really publishes: a `method` member derives an
  // empty argument list from its arity, and `setColor` takes one (the RGB object). This test used to
  // pass `args: []` — a shape no device can produce — and the colour wheel was never installed on a
  // real light, because the install asked `callableActions`, which means "takes no arguments".
  const { capabilities, bindings } = capabilitiesFor({
    details: [
      {
        capability: 'smart_light',
        reads: [{ property: 'lightPower', type: 'bool', writable: true }],
        actions: [{ name: 'setColor' }],
      },
    ],
  } as never);
  assert.ok(capabilities.includes('light_hue'));
  assert.ok(capabilities.includes('light_saturation'));
  assert.equal(bindings.get('light_hue')?.color, true);
  assert.equal(bindings.get('light_saturation')?.writable, true);
  // No white channels, so no temperature: the picker stays a colour wheel alone.
  assert.ok(!capabilities.includes('light_temperature') && !capabilities.includes('light_mode'));
});

test('a light with white channels gets a colour temperature beside its colour', () => {
  const { capabilities, bindings } = capabilitiesFor({
    details: [{ capability: 'smart_light', reads: [], actions: [{ name: 'setColor' }, { name: 'setColorRgbcw' }] }],
  } as never);
  for (const id of ['light_hue', 'light_saturation', 'light_temperature', 'light_mode', 'eufy_rgbcw']) {
    assert.ok(capabilities.includes(id), id);
  }
  assert.equal(bindings.get('light_temperature')?.color, true);
  assert.equal(bindings.get('light_mode')?.color, true);
});

test('the SDK publishes setColor with no argument spec — the shape the colour install must accept', () => {
  // The guard behind the test above: it asserts against a literal, so it can only stay honest if the
  // real module table is checked too. `setColor` is a method taking one argument and declaring no
  // `args`, so `describeBound` publishes it with `args: undefined` — never `[]`.
  const members = (CAPABILITY_MODULES as Record<string, { members?: Record<string, { args?: unknown; method?: unknown }> }>)
    .smart_light?.members;
  const setColor = members?.setColor;
  assert.ok(typeof setColor?.method === 'function', 'setColor is a method member');
  assert.equal(setColor?.args, undefined, 'setColor publishes no argument spec');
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
  // The detections and nothing else. How LONG each stays latched is a driver setting, not a
  // capability riding along beside them — see lib/preferences.ts.
  assert.deepEqual(capabilities, ['alarm_motion', 'eufy_detect_pet']);
  // No binding: there is no property to publish from, and `refresh()` must not clear what the latch
  // is holding. See lib/detection.ts.
  assert.equal(bindings.size, 0);
});

test('a capability that binds no surface still installs the detections it emits', () => {
  // `person_detection` has no members and no actions: a person is a push event, and no owned camera
  // reports a detection-enable or detected-state param for the SDK to model. `describe().details` is
  // built from the LIVE BOUND OBJECTS, so a module with nothing to bind lands in no descriptor at
  // all — it is named in `describe().capabilities` and nowhere else. Read `details` alone and
  // `personDetected` reaches this app by no route, which is what took `eufy_detect_person` off every
  // camera and doorbell, and with it the sensor row, Insights, and the "A person was detected" Flow
  // card (each detection card is filtered on its own capability — see detectionCardFilter).
  const { capabilities, bindings } = capabilitiesFor({
    capabilities: ['motion', 'person_detection'],
    details: [{ capability: 'motion', reads: [], actions: [], events: ['motion'] }],
  } as never);
  assert.deepEqual(capabilities, ['alarm_motion', 'eufy_detect_person', 'eufy_detect_stranger']);
  // Fed by events like every other detection, so no binding — see lib/detection.ts.
  assert.equal(bindings.size, 0);
});

test('a described capability keeps the event list the SDK gave THIS device', () => {
  // The fallback above is for a capability `details` does not mention, and only that. Where there is
  // a descriptor its event list is the SDK's per-device evidence, and the module's static
  // declaration must never widen it: `motion`'s module declares vehicle and dog alongside the rest,
  // and a unit the SDK describes as classifying neither must not be handed them anyway. That gate is
  // the whole reason an indoor cam stopped being offered a vehicle card.
  const { capabilities } = capabilitiesFor({
    capabilities: ['motion'],
    details: [{ capability: 'motion', reads: [], actions: [], events: ['motion'] }],
  } as never);
  assert.ok(CAPABILITY_MODULES.motion.events?.some((e) => e.emit === 'vehicleDetected'));
  assert.deepEqual(capabilities, ['alarm_motion']);
});

test('a manifest that names no capabilities is unchanged by the fallback', () => {
  // Every test above passes `{ details }` and nothing else, and a caller holding a bare manifest may
  // too. Absent, the fallback contributes nothing rather than throwing.
  assert.deepEqual(capabilitiesFor({ details: [] }).capabilities, []);
  assert.deepEqual(capabilitiesFor({ capabilities: [], details: [] } as never).capabilities, []);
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
  assert.deepEqual(capabilityDiff(capabilities, capabilities), { add: [] });
  // And what the old comparison did: bindings vs wanted, which never converges.
  assert.deepEqual(capabilityDiff(bindings.keys(), capabilities), {
    add: ['alarm_motion', 'eufy_detect_pet'],
  });
});

test('a capability once installed stays, however little the device has reported yet', () => {
  // The regression this pins: a robot vacuum restarting describes only the handful of data points its
  // secure-MQTT wire has delivered so far, and a full diff against that stripped every other control
  // off the tile — twenty-two of them on one Omni X10 Pro — only for them to trickle back over the
  // following minutes. Missing from a pass is "not arrived yet", never "gone".
  const installed = ['vacuumcleaner_state', 'measure_battery', 'eufy_vacuum_clean_childlock', 'eufy_vacuum_clean_petmode'];
  assert.deepEqual(capabilityDiff(installed, ['measure_battery']), { add: [] });
  assert.deepEqual(capabilityDiff(installed, []), { add: [] });
  // What does arrive is still added, once.
  assert.deepEqual(capabilityDiff(installed, ['measure_battery', 'eufy_vacuum_clean_aisee', 'eufy_vacuum_clean_aisee']), {
    add: ['eufy_vacuum_clean_aisee'],
  });
});

// ── a write nothing can reach ──

test('a read is writable only where some module supplies a write under its name', () => {
  // The SDK's `writable` means "a setter exists", and for a `writtenElsewhere` member the setter can
  // be a METHOD with its own signature rather than a named property write — which `setProperty`, the
  // only write path this app has, cannot resolve. `locating` is that case: its setter is `locate()`.
  assert.equal(hasWriteRoute('locating'), false, 'locate.locating has no name-resolvable write');
  assert.equal(hasWriteRoute('recordingMode'), false, 'rtsp.recordingMode is written by setRecordingMode');
  // The other kind of `writtenElsewhere`: a sibling capability owns a plain write under the same name.
  assert.equal(hasWriteRoute('ringtoneVolume'), true, "audio owns the doorbell's ringtone volume");
  assert.equal(hasWriteRoute('motionDetection'), true, 'an ordinary writable property has a route');
});

test('a schema-writable read with no write route binds read-only, not as a control that throws', () => {
  // `locate.locating` is withheld outright (its control is the "Find the robot" card), so the live
  // case for this rule is the NAS recording mode: a real readout whose write is a two-frame method.
  const r = resolveRead('rtsp', {
    accessor: 'recordingMode',
    property: 'recordingMode',
    type: 'enum',
    writable: true,
    values: [0, 1],
    labels: { 0: 'Events', 1: 'Continuous' },
  });
  assert.equal(r.writable, false, 'no route means no listener and no Flow card');
  assert.equal(shapeOf({ type: 'enum', writable: false }).uiComponent, 'sensor', 'and so a readout, not a picker');
});

// ── properties that belong to another kind of device ──

test('a camera-only battery setting is offered on a camera and not on a robot', () => {
  // The bug this table exists for: a robot vacuum carries the `battery` capability for its charge
  // level, and with it came a camera's "Turn Record Auto Stop on or off" as a Flow card.
  assert.ok(TILE_SCOPED['battery.recordAutoStop'], 'recordAutoStop is scoped');
  assert.equal(isOfferedOnTile('camera', 'battery', 'recordAutoStop'), true);
  assert.equal(isOfferedOnTile('doorbell', 'battery', 'recordAutoStop'), true);
  assert.equal(isOfferedOnTile('vacuum', 'battery', 'recordAutoStop'), false);
  assert.equal(isOfferedOnTile('mower', 'battery', 'recordAutoStop'), false);
  // A property nobody scoped is offered everywhere, and so is anything when no tile is in hand.
  assert.equal(isOfferedOnTile('vacuum', 'battery', 'battery'), true);
  assert.equal(isOfferedOnTile(undefined, 'battery', 'recordAutoStop'), true);
});

test('a scoped property binds on its own tile and is skipped on another', () => {
  const details = [
    {
      capability: 'battery',
      accessor: 'battery',
      reads: [{ accessor: 'recordAutoStop', property: 'recordAutoStop', type: 'bool', writable: true }],
      actions: [],
    },
  ];
  const onCamera = capabilitiesFor({ details }, 'camera');
  assert.ok(onCamera.capabilities.includes('eufy_battery_recordautostop'));
  const onVacuum = capabilitiesFor({ details }, 'vacuum');
  assert.ok(!onVacuum.capabilities.includes('eufy_battery_recordautostop'));
  // Not a skip, either: it is a real reading that belongs to another device, not one we failed to render.
  assert.deepEqual(onVacuum.skipped, []);
});

// ── a named domain is an enum, whatever the wire stores it as ──

test('labels make a value an enum picker, so a tile never shows a raw wire number', () => {
  // A robot's suction is stored as 0..5 and typed `number`; its labels are Quiet..MaxPro.
  const labels = { 0: 'Quiet', 1: 'Standard', 2: 'Turbo' };
  assert.deepEqual(shapeOf({ type: 'number', writable: true, labels }), {
    type: 'enum',
    uiComponent: 'picker',
    insights: false,
  });
  // Read-only, so a readout rather than a picker the user cannot move.
  assert.equal(shapeOf({ type: 'number', writable: false, labels }).uiComponent, 'sensor');
  // Without labels the same property is what it always was.
  assert.equal(shapeOf({ type: 'number', writable: true }).type, 'number');
});

test('a numeric kind makes a value a number, whatever type stores it', () => {
  // `motion.snoozeTime` is stored as the snooze config and read as its duration: `describe()` reports
  // the stored type beside the decoded kind.
  const snooze = { property: 'snoozeTime', type: 'string', kind: 'seconds', writable: true };
  assert.deepEqual(shapeOf(snooze), { type: 'number', uiComponent: 'slider', insights: true });
  const r = resolveRead('motion', snooze);
  assert.equal(r.id, 'eufy_motion_snoozetime');
  // The tile shows minutes, the device takes seconds.
  assert.equal(r.read?.(9000), 150);
  assert.equal(r.read?.(undefined), undefined);
  assert.equal(r.write?.(150), 9000);
  // Without a numeric kind a string stays a readout.
  assert.equal(shapeOf({ type: 'string', writable: true }).type, 'string');
});

test('ownedProperties carries the kind a decoding getter answers', () => {
  const snooze = ownedProperties('motion').find((p) => p.name === 'snoozeTime');
  assert.equal(snooze?.kind, 'seconds');
});

test('a labelled number binds as an enum, with the coercion Homey needs on both sides', () => {
  const r = resolveRead('suction', {
    accessor: 'level',
    property: 'suction',
    type: 'number',
    writable: true,
    values: [0, 1, 2],
    labels: { 0: 'Quiet', 1: 'Standard', 2: 'Turbo' },
  });
  assert.equal(r.id, 'eufy_suction_suction');
  // Homey enum option ids are strings (they are JSON keys); the SDK stores the number.
  assert.equal(r.read?.(2), '2');
  assert.equal(r.write?.('2'), 2);
});

// ── a picker narrowed to what THIS robot offers, by installing a narrower definition ──

const LEVELS = ['0', '1', '2', '3', '4', '5'];

/** A robot's suction read, as `describe().details` reports it. */
const suctionDetail = {
  details: [
    {
      capability: 'suction',
      accessor: 'suction',
      reads: [
        {
          accessor: 'level',
          property: 'suction',
          type: 'number',
          writable: true,
          values: [0, 1, 2, 3, 4, 5],
          labels: { 0: 'Quiet', 1: 'Standard', 2: 'Turbo', 3: 'Max', 4: 'BoostIQ', 5: 'MaxPro' },
        },
      ],
      actions: [],
    },
  ],
};

test('a robot is installed the suction picker covering the levels its catalog offers', () => {
  // Per-device `setCapabilityOptions({ values })` did not narrow the tile's picker, so the narrowing is
  // a different DEFINITION: the X10 Omni's Quiet..Max are their own capability id.
  assert.equal(domainVariantId('eufy_suction_suction', LEVELS, [0, 1, 2, 3]), 'eufy_suction_suction_0_1_2_3');
  // Whatever order the catalog lists them in.
  assert.equal(domainVariantId('eufy_suction_suction', LEVELS, [2, 0, 1]), 'eufy_suction_suction_0_1_2');
  // A set with a gap gets the shortest prefix that holds all of it: every level it offers is on the
  // picker, and the gap is refused at the write.
  assert.equal(domainVariantId('eufy_suction_suction', LEVELS, [0, 1, 3]), 'eufy_suction_suction_0_1_2_3');
  // The whole scale, or anything reaching MaxPro, is the base — what every robot carried before this.
  assert.equal(domainVariantId('eufy_suction_suction', LEVELS, [0, 1, 2, 3, 4, 5]), 'eufy_suction_suction');
  assert.equal(domainVariantId('eufy_suction_suction', LEVELS, [0, 5]), 'eufy_suction_suction');
  // Levels outside the scale are not options, and a set naming only those narrows nothing.
  assert.equal(domainVariantId('eufy_suction_suction', LEVELS, [0, 1, 97]), 'eufy_suction_suction_0_1');
  assert.equal(domainVariantId('eufy_suction_suction', LEVELS, [97]), 'eufy_suction_suction');
});

test('a robot that names no levels keeps the picker it already has', () => {
  // The catalog is fetched; a start where the fetch failed must not put six levels back on a picker
  // that was correctly narrowed on the last one.
  assert.equal(
    domainVariantId('eufy_suction_suction', LEVELS, undefined, ['onoff', 'eufy_suction_suction_0_1_2_3']),
    'eufy_suction_suction_0_1_2_3',
  );
  assert.equal(domainVariantId('eufy_suction_suction', LEVELS, [], ['eufy_suction_suction_0_1']), 'eufy_suction_suction_0_1');
  assert.equal(domainVariantId('eufy_suction_suction', LEVELS, undefined, ['onoff']), 'eufy_suction_suction');
});

test('every option set a robot can name has a definition to install', () => {
  // One per prefix, five for six levels — and total: any set a catalog names lands on one of them.
  const variants = domainVariants(LEVELS);
  assert.deepEqual(variants, [['0'], ['0', '1'], ['0', '1', '2'], ['0', '1', '2', '3'], ['0', '1', '2', '3', '4']]);
  const ids = new Set(variants.map((v) => variantIdFor('eufy_suction_suction', v)));
  for (let mask = 1; mask < 2 ** LEVELS.length; mask++) {
    const offered = LEVELS.filter((_, i) => mask & (1 << i));
    const id = domainVariantId('eufy_suction_suction', LEVELS, offered.map(Number));
    assert.ok(id === 'eufy_suction_suction' || ids.has(id), `no definition for ${id}`);
    const def = id === 'eufy_suction_suction' ? LEVELS : (variants.find((v) => variantIdFor('eufy_suction_suction', v) === id) ?? []);
    for (const level of offered) assert.ok(def.includes(level), `${id} leaves off offered level ${level}`);
  }
  // And the generator wrote each of them.
  for (const id of ids) {
    const def = JSON.parse(readFileSync(`.homeycompose/capabilities/${id}.json`, 'utf8')) as { values: { id: string }[] };
    assert.equal(id, variantIdFor('eufy_suction_suction', def.values.map((v) => v.id)));
  }
});

test('the reconcile installs the variant, and replaces the one it supersedes', () => {
  const domains = (supported: unknown, installed: string[] = []) => ({ supported: () => supported, installed });
  const narrowed = capabilitiesFor(suctionDetail, 'vacuum', domains([0, 1, 2, 3]));
  assert.ok(narrowed.capabilities.includes('eufy_suction_suction_0_1_2_3'));
  assert.ok(!narrowed.capabilities.includes('eufy_suction_suction'));
  assert.equal(narrowed.bindings.get('eufy_suction_suction_0_1_2_3')?.property, 'suction');
  // No device in hand — the pair list — is the base.
  assert.ok(capabilitiesFor(suctionDetail, 'vacuum').capabilities.includes('eufy_suction_suction'));

  // A robot that came up on the base before its catalog arrived sheds it once the variant is chosen —
  // and only then: a pass that does not mention suction at all removes nothing.
  assert.deepEqual(
    supersededVariants(['onoff', 'eufy_suction_suction'], narrowed.capabilities),
    ['eufy_suction_suction'],
  );
  assert.deepEqual(supersededVariants(['eufy_suction_suction_0_1_2_3'], narrowed.capabilities), []);
  assert.deepEqual(supersededVariants(['eufy_suction_suction'], ['onoff']), []);
  assert.deepEqual(supersededVariants(['eufy_suction_boostiq'], narrowed.capabilities), []);
});

test('a Flow card keyed by the base finds the variant its robot carries', () => {
  assert.equal(variantBaseOf('eufy_suction_suction_0_1_2_3'), 'eufy_suction_suction');
  assert.equal(variantBaseOf('eufy_suction_suction'), 'eufy_suction_suction');
  assert.equal(variantBaseOf('eufy_suction_boostiq'), undefined);
});

// ── one light-effect picker, over the runtime catalog ──

/** The light's two effect reads, as `describe().details` reports them. */
const effectReads = [
  { accessor: 'effectId', property: 'lightEffectId', type: 'number', writable: false },
  { accessor: 'cloudEffectId', property: 'lightCloudEffectId', type: 'number', writable: false },
];

const effectDetail = (actions: { name: string }[]) => ({
  details: [{ capability: 'smart_light', accessor: 'smartLight', reads: effectReads, actions }],
});

test('the light keeps one effect control, a picker over the runtime catalog', () => {
  // The selected id is withheld; the RUNNING one is kept, because the SDK says that is the read that
  // answers whether an effect is playing.
  assert.ok(WITHHELD.has('smart_light.lightEffectId'), 'the selected-effect id is withheld');
  assert.deepEqual(LOOKUPS['smart_light.lightCloudEffectId'], { catalog: 'lightEffect', select: 'setEffect' });

  const { capabilities, bindings } = capabilitiesFor(effectDetail([{ name: 'setEffect' }]), 'light');
  assert.ok(!capabilities.includes('eufy_smart_light_lighteffectid'), 'only one effect control');
  assert.ok(capabilities.includes('eufy_smart_light_lightcloudeffectid'));
  const binding = bindings.get('eufy_smart_light_lightcloudeffectid');
  assert.equal(binding?.lookup, 'lightEffect', 'the domain comes from the runtime catalog');
  assert.equal(binding?.select, 'setEffect', 'the picker writes through the SDK selector');
  assert.equal(binding?.writable, true, 'the picker is a control, not a readout');
});

test('a light that installed no selector keeps the picker, and the write is what refuses', () => {
  // Writable like a command capability: the app accepts the write so the REFUSAL can name a reason,
  // rather than the control silently going read-only. `select` absent is what `select()` refuses on.
  const { bindings } = capabilitiesFor(effectDetail([]), 'light');
  const binding = bindings.get('eufy_smart_light_lightcloudeffectid');
  assert.equal(binding?.lookup, 'lightEffect');
  assert.equal(binding?.select, undefined, 'no selector was installed on this unit');
  assert.equal(binding?.writable, true, 'the write reports what the device cannot do');
});

test('the effect capability ships a seeded domain, because the real one is per account', () => {
  // Homey renders an enum from its `values` and the generator refuses an empty domain, so the
  // definition carries the one id that is always meaningful: `0`, which the light reports when no
  // effect is playing. The device widens it — see `syncCatalogOptions`.
  assert.equal(LOOKUP_SHAPE.type, 'enum');
  assert.equal(LOOKUP_SHAPE.uiComponent, 'picker');
  assert.equal(LOOKUP_SHAPE.insights, false, 'an effect selection is not a reading');
  assert.deepEqual(
    CATALOG_SEED.map((v) => v.id),
    [NO_CATALOG_ENTRY],
  );
});

test('the effect catalog the lookup reads from is the one the SDK publishes', () => {
  // The lookup is keyed by the FLAT property name, which is not the member key — `effectId` is
  // published as `lightEffectId`. A key spelled with the member name silently matches nothing.
  const members = (CAPABILITY_MODULES as Record<string, { members?: Record<string, { property?: string }> }>)
    .smart_light?.members;
  assert.equal(members?.effectId?.property, 'lightEffectId');
  assert.equal(members?.cloudEffectId?.property, 'lightCloudEffectId');
});

test('a binding names the getter its value is read through', () => {
  const { bindings } = capabilitiesFor({
    details: [
      {
        capability: 'doorbell',
        accessor: 'doorbell',
        reads: [
          { accessor: 'videoQuality', property: 'videoQuality', type: 'number', writable: false, labels: { 0: 'Auto' } },
          { accessor: 'highCompressionEncoding', property: 'highCompressionEncoding', type: 'bool', writable: false },
        ],
        actions: [],
      },
    ],
  });
  const quality = bindings.get('eufy_doorbell_videoquality');
  assert.equal(quality?.boundAs, 'doorbell');
  assert.equal(quality?.accessor, 'videoQuality');
  assert.equal(bindings.get('eufy_doorbell_highcompressionencoding')?.accessor, 'highCompressionEncoding');
});

test('a manifest naming no accessor leaves the binding on the flat read', () => {
  const { bindings } = capabilitiesFor({
    details: [{ capability: 'camera', reads: [{ property: 'statusLed', type: 'bool', writable: false }] }],
  });
  const binding = bindings.get('eufy_camera_statusled');
  assert.equal(binding?.boundAs, undefined);
  assert.equal(binding?.accessor, undefined);
});

test('a bound value is read from the getter, not from the stored payload', () => {
  // The doorbell's 1705 holds the live-view quality AND the encoding flag in one integer: 5 is
  // Auto (5 % 5) plus high compression (>= 5). The getters decode it; the flat namespace does not,
  // and publishing the 5 straight through put it against an enum whose domain is 0-3.
  const bound = { doorbell: { videoQuality: 0, highCompressionEncoding: true } };
  const values = { videoQuality: { value: 5 } };
  const get = (accessor) => bound[accessor];

  assert.equal(readValue({ boundAs: 'doorbell', accessor: 'videoQuality', property: 'videoQuality' }, get, values), 0);
  assert.equal(
    readValue(
      // A borrowed read has no entry of its own in the flat namespace — the getter is the only way in.
      { boundAs: 'doorbell', accessor: 'highCompressionEncoding', property: 'highCompressionEncoding' },
      get,
      values,
    ),
    true,
  );
});

test('a binding with no getter still reads the flat property', () => {
  const values = { statusLed: { value: true } };
  assert.equal(readValue({ property: 'statusLed' }, () => undefined, values), true);
});

test('an unbound capability answers nothing rather than falling back to the payload', () => {
  // Falling through would publish the stored payload, which is the bug the getter exists to avoid.
  const values = { videoQuality: { value: 5 } };
  const binding = { boundAs: 'doorbell', accessor: 'videoQuality', property: 'videoQuality' };
  assert.equal(readValue(binding, () => undefined, values), 5, 'no bound object at all is the flat read');
  assert.equal(readValue(binding, () => ({}), values), undefined, 'a bound object without the getter is silent');
});

test('a value the device has never reported publishes nothing', () => {
  assert.equal(readValue({ property: 'statusLed' }, () => undefined, {}), undefined);
});

test('an empty manifest reconciles to nothing, so the caller must not apply it blindly', () => {
  // The hazard `reconcileCapabilities` guards: `describe()` answers empty `details` while the SDK is
  // between bindings (a re-login, or `rebindReads` after a report widened the evidence), and taking
  // that at face value strips a device of every control it had — the live-video preference with them.
  // This pins the mapping's own answer; lib/device-base.ts is what declines to act on it.
  assert.deepEqual(capabilitiesFor({ details: [] }).capabilities, []);
});

test('nothing installs the retired live-video capability any more', () => {
  // It is a driver setting on the camera and doorbell tiles again. The gate it used to carry picked
  // out every camera-codec device there is, because `camera` is a codec baseline — so the per-device
  // question it was moved for was never actually being asked. test/preferences.test.ts holds the row.
  for (const capability of ['camera', 'rtsp', 'arming']) {
    const caps = capabilitiesFor({ details: [{ capability, reads: [], actions: [] }] }, 'camera').capabilities;
    assert.ok(!caps.includes('eufy_live_video'), `a device reporting ${capability} was installed it`);
  }
});

test('a camera that can be switched but not read still gets its onoff', () => {
  // The T8410 case. The SDK gates a READ on the device having reported the param behind it (1035, or
  // its 2001 alias) and installs the SETTER separately — so a unit whose cloud record carries neither
  // publishes `setEnabled` and no `enabled`, and `onoff` used to vanish with the read.
  const out = capabilitiesFor({
    details: [{ capability: 'camera', reads: [], actions: [{ name: 'setEnabled' }] }],
  });
  assert.ok(out.capabilities.includes('onoff'), 'a camera the SDK will switch must offer the switch');
  const binding = out.bindings.get('onoff');
  assert.equal(binding.writable, true);
  assert.deepEqual(binding.setter, { method: 'setEnabled', arg: 'enabled' });
  // Marked provisional, which is what lets the read take over later.
  assert.equal(binding.driveOnly, true);
});

test('a camera whose spotlight can be switched but not read still gets its button', () => {
  const detail = { capability: 'light', reads: [], actions: [{ name: 'set' }] };
  const { capabilities, bindings } = capabilitiesFor({ details: [detail] }, 'camera');
  assert.deepEqual(capabilities, ['eufy_light_light']);
  assert.deepEqual(bindings.get('eufy_light_light').setter, { method: 'set', arg: 'isOn' });
  assert.deepEqual(capabilitiesFor({ details: [{ ...detail, actions: [] }] }, 'camera').capabilities, []);
});

test('a switch that cannot be read is shown as on, not left to draw itself off', () => {
  // The other half of the T8410 case, and the one a tester actually saw: the capability came back,
  // but nothing ever publishes to a binding with no read, so Homey held `onoff` at `null` — and a
  // `null` boolean draws as OFF. Three of their six cameras sat on the tile switched off while
  // running, answering and streaming ("EufyGarage — it is on, but reported as off").
  //
  // `true` is the honest seed rather than a guess: every other path in the app already reads "no
  // reading" as on (`switchedOff()` tests `=== false` so a camera with no power switch is served
  // normally), so this makes the tile agree with the behaviour instead of contradicting it.
  // lib/device-base.ts is what does it — there is no Homey here to hold a capability value.
  const base = readFileSync('lib/device-base.ts', 'utf8');
  const seed = base.slice(base.indexOf('private async seedDrivenPower('));
  assert.ok(seed.length, 'nothing seeds a drive-only onoff');
  const body = seed.slice(0, 600);
  assert.match(body, /driveOnly/, 'the seed is not gated on the binding having no read');
  assert.match(body, /getCapabilityValue\('onoff'\) !== null/, 'the seed overwrites a value already held');
  assert.match(body, /setCapabilityValue\('onoff', true\)/, 'the seed does not show the camera as on');
  assert.ok(base.includes('await this.seedDrivenPower();'), 'the seed is never run');
});

test('the read wins wherever the device offers one', () => {
  // Same capability, same setter, but the getter installed too. The reads loop must own `onoff` — its
  // binding can publish state — and the setter path must not shadow it.
  const out = capabilitiesFor({
    details: [
      {
        capability: 'camera',
        reads: [{ property: 'enabled', type: 'bool', writable: true, accessor: 'enabled' }],
        actions: [{ name: 'setEnabled' }],
      },
    ],
  });
  const binding = out.bindings.get('onoff');
  assert.equal(binding.driveOnly, undefined, 'a readable capability is not provisional');
  assert.equal(binding.property, 'enabled');
});

test('nothing is invented for a capability this app does not map', () => {
  // The STANDARD table is the allowlist. A setter with no mapping must stay absent rather than
  // becoming a control with no meaning.
  const out = capabilitiesFor({
    details: [{ capability: 'camera', reads: [], actions: [{ name: 'setWatermark' }] }],
  });
  assert.deepEqual(out.capabilities, [], 'only mapped, writable standard members qualify');
});

test('a capability carrying no options reads as an empty domain, so the first install still happens', () => {
  // What the light-effect picker was stuck on: `getCapabilityOptions` throws `Invalid Capability`
  // for a runtime-added capability that has no options entry yet, and the caller treats that as
  // "nothing installed" — an empty key never matches a real domain, so the domain gets written.
  assert.equal(installedDomain(undefined), '');
  assert.equal(installedDomain({}), '');
  assert.notEqual(installedDomain(undefined), domainKey(CATALOG_SEED));
});

test('a domain that matches what is installed is not written again', () => {
  const values = [...CATALOG_SEED, { id: '12', title: { en: 'Aurora' } }];
  assert.equal(installedDomain({ values }), domainKey(values));
});

test('the domain key tracks ids, their order, and the titles', () => {
  // The titles are in the key because they are what the picker SHOWS. While the key was ids-only, a
  // change that rewrote labels and touched no id — which is exactly what disambiguating duplicate
  // gallery names does — compared equal on every device that already had a domain, so the new labels
  // were never installed and the identical rows stayed.
  const a = [{ id: '1', title: { en: 'Aurora' } }, { id: '2', title: { en: 'Blaze' } }];
  assert.notEqual(domainKey(a), domainKey([{ id: '1', title: { en: 'renamed' } }, { id: '2', title: { en: 'Blaze' } }]));
  assert.equal(domainKey(a), domainKey([{ id: '1', title: { en: 'Aurora' } }, { id: '2', title: { en: 'Blaze' } }]));
  assert.notEqual(domainKey(a), domainKey([...a].reverse()));
});

test('a name the gallery repeats across ids is labelled apart, and a unique one is left alone', () => {
  // eufy lists one scene under several category tabs, so the id-band scan returns the same name at
  // several ids. Ids are unique, so these are not duplicate entries — but the picker renders titles,
  // and four rows reading "Rainbow" are four rows a person cannot choose between.
  const labels = effectLabels([
    { lightId: 10450, name: 'Rainbow' },
    { lightId: 10023, name: 'Rainbow' },
    { lightId: 10777, name: 'Aurora' },
  ]);
  assert.equal(labels.get(10450), 'Rainbow (10450)', 'a collision takes the id that tells it apart');
  assert.equal(labels.get(10023), 'Rainbow (10023)');
  assert.equal(labels.get(10777), 'Aurora', 'a name that occurs once is not suffixed with noise');
});

test('a collision is judged case- and space-insensitively', () => {
  // Two rows differing only in capitalisation or padding read as duplicates to the person scrolling
  // them, so they are one name for the purpose of telling them apart.
  const labels = effectLabels([
    { lightId: 1, name: 'Sunset' },
    { lightId: 2, name: ' sunset ' },
  ]);
  assert.equal(labels.get(1), 'Sunset (1)');
  assert.equal(labels.get(2), 'sunset (2)', 'the label keeps the vendor spelling, trimmed');
});

test('an entry with no usable name falls back to its id rather than a blank row', () => {
  // The catalog carries `name: ''` as well as no name at all, and `??` passes the empty string
  // through — which rendered as an empty picker row, and several of them as identical empty rows.
  const labels = effectLabels([
    { lightId: 7 },
    { lightId: 8, name: '' },
    { lightId: 9, name: '   ' },
  ]);
  assert.equal(labels.get(7), 'Effect 7');
  assert.equal(labels.get(8), 'Effect 8');
  assert.equal(labels.get(9), 'Effect 9');
});

test('every gallery entry keeps its own label, because the picker must carry every id', () => {
  // Disambiguation must never collapse entries: the domain has to hold every id the capability can
  // report, or a light playing a dropped effect falls back to a bare `Effect <id>`.
  const entries = [
    { lightId: 1, name: 'Rainbow' },
    { lightId: 2, name: 'Rainbow' },
    { lightId: 3, name: 'Rainbow' },
  ];
  const labels = effectLabels(entries);
  assert.equal(labels.size, entries.length, 'no entry was dropped');
  assert.equal(new Set(labels.values()).size, entries.length, 'no two entries share a label');
});

// ── the snapshot button ──

/** A camera detail as `describe()` reports one, with the members this app gates the button on. */
const cameraDetail = (actions: readonly string[]): Detail =>
  ({ capability: 'camera', reads: [], actions: actions.map((name) => ({ name })) }) as never;

test('a camera that can deliver frames gets the snapshot button', () => {
  for (const tile of ['camera', 'doorbell'] as const) {
    const { capabilities, bindings } = capabilitiesFor({ details: [cameraDetail(['live'])] }, tile);
    assert.ok(capabilities.includes(SNAPSHOT_CAPABILITY), `no snapshot button on the ${tile} tile`);
    // A capability and NO binding, like a detection: there is no property to publish from, and
    // `refresh()` must not touch a button whose only value is the press.
    assert.equal(bindings.has(SNAPSHOT_CAPABILITY), false, 'the button was given a property binding');
  }
});

test('a camera the SDK gave no live pull gets no snapshot button', () => {
  // The rule the whole capability set exists for: a control that cannot reach the device is not
  // offered. The *Take a snapshot* Flow card still covers the rare camera whose station is already
  // serving RTSP — see `canSnapshot` in lib/camera-device.ts.
  const { capabilities } = capabilitiesFor({ details: [cameraDetail(['snapshotStored'])] }, 'camera');
  assert.equal(capabilities.includes(SNAPSHOT_CAPABILITY), false);
});

test('a device that is not a camera or a doorbell never gets the snapshot button', () => {
  // `camera` is a codec baseline in the SDK, not a product: the tile is what says this device has a
  // lens somebody would point at. Only the two camera tiles run EufyCameraDevice, so only they have a
  // listener behind the button.
  const { capabilities } = capabilitiesFor({ details: [cameraDetail(['live'])] }, 'sensor');
  assert.equal(capabilities.includes(SNAPSHOT_CAPABILITY), false);
});

test('a host that cannot decode a still offers no snapshot button', () => {
  // Homey Cloud spawns no `ffmpeg`, so a press there could only time out.
  const { capabilities } = capabilitiesFor({ details: [cameraDetail(['live'])] }, 'camera', undefined, undefined, false);
  assert.equal(capabilities.includes(SNAPSHOT_CAPABILITY), false);
});

test('a snapshot button already installed is taken off a host that cannot decode a still', () => {
  assert.deepEqual(hostRefusedInstalled(['onoff', SNAPSHOT_CAPABILITY], false), [SNAPSHOT_CAPABILITY]);
  assert.deepEqual(hostRefusedInstalled(['onoff', SNAPSHOT_CAPABILITY], true), []);
  assert.deepEqual(hostRefusedInstalled(['onoff'], false), []);
});

// ── the pan-tilt marker ──

/** A ptz detail as `describe()` reports one: the module's verbs, published with no arguments. */
const ptzDetail = (actions: readonly string[]): Detail =>
  ({ capability: 'ptz', reads: [], actions: actions.map((name) => ({ name, args: [] })) }) as never;

test('a camera the SDK gave the movement verbs is marked as pan-tilt', () => {
  for (const tile of ['camera', 'doorbell'] as const) {
    const { capabilities, bindings } = capabilitiesFor(
      { details: [ptzDetail(['left', 'right', 'up', 'down', 'rotate'])] },
      tile,
    );
    assert.ok(capabilities.includes(PTZ_CAPABILITY), `no pan-tilt marker on the ${tile} tile`);
    // A marker, not a reading: nothing publishes into it, so `refresh()` must find nothing to push.
    assert.equal(bindings.has(PTZ_CAPABILITY), false, 'the marker was given a property binding');
  }
});

test('a fixed camera gets no pan-tilt marker, so the pan and tilt cards never reach it', () => {
  // The SDK decides what can move — `ptz` lands on a device only when its detection spec matches —
  // so a camera with no ptz capability at all has no detail here to mark.
  const { capabilities } = capabilitiesFor({ details: [cameraDetail(['live'])] }, 'camera');
  assert.equal(capabilities.includes(PTZ_CAPABILITY), false);
});

test('the marker names the verbs the cards drive, not the capability being present', () => {
  // `ptz` also carries `zoom` and `preset`, which are gated separately and are not what the four
  // cards call. A module that arrived without the movement verbs would mark a camera that cannot
  // move — the one thing the marker exists to prevent.
  const { capabilities } = capabilitiesFor({ details: [ptzDetail(['zoom', 'preset'])] }, 'camera');
  assert.equal(capabilities.includes(PTZ_CAPABILITY), false);
});

// ── the robot vacuum's markers ──

test('a robot is marked for the dock and follow functions it has, and only those', () => {
  const detail = (capability: string, actions: readonly string[]): Detail =>
    ({ capability, reads: [], actions: actions.map((name) => ({ name, args: [] })) }) as never;
  const marked = (dock: string[], clean: string[]) => {
    const { capabilities, bindings } = capabilitiesFor(
      { details: [detail('vacuum_dock', dock), detail('vacuum_clean', clean)] },
      'vacuum',
    );
    const ids = Object.keys(CARD_MARKERS).filter((id) => capabilities.includes(id));
    assert.ok(ids.every((id) => !bindings.has(id)), 'a marker was given a property binding');
    return ids;
  };
  assert.deepEqual(marked(['emptyDust', 'washMops', 'dryMops'], ['stopSmartFollow']), ['eufy_mop_dock', 'eufy_dust_dock', 'eufy_smart_follow']);
  assert.deepEqual(marked(['emptyDust'], ['stopCleaning']), ['eufy_dust_dock']);
  assert.deepEqual(marked(['washMops', 'dryMops'], []), ['eufy_mop_dock']);
  assert.deepEqual(marked([], ['stopCleaning']), []);
});

test('a safe is not offered the auto-lock card, and a door lock is', () => {
  const marked = (sn: string): boolean =>
    capabilitiesFor(
      { sn, details: [{ capability: 'lock', reads: [], actions: ['lock', 'unlock', 'setAutoLock'].map((name) => ({ name, args: [] })) }] as never },
      'lock',
    ).capabilities.includes('eufy_auto_lock');
  assert.equal(marked('T7400P0000000000'), false);
  assert.equal(marked('T8502P0000000000'), true);
});

test('a camera on a HomeBase is not offered the notification card, which would replace the table of the whole station', () => {
  const marked = (tile: 'camera' | 'station', standalone: boolean): boolean =>
    capabilitiesFor(
      { details: [{ capability: 'arming', reads: [], actions: [{ name: 'setDeviceNotification', args: [] }] }] as never },
      tile,
      undefined,
      standalone,
    ).capabilities.includes('eufy_mode_notifications');
  assert.equal(marked('camera', true), true);
  assert.equal(marked('camera', false), false);
  assert.equal(marked('station', false), true);
});

test('a station is offered the alarm cards only when it can sound its alarm', () => {
  const marked = (tile: 'camera' | 'station', actions: readonly string[]): boolean =>
    capabilitiesFor(
      { details: [{ capability: 'siren', reads: [], actions: actions.map((name) => ({ name, args: [] })) }] as never },
      tile,
    ).capabilities.includes('eufy_station_alarm');
  assert.equal(marked('station', ['trigger', 'stop']), true);
  assert.equal(marked('station', []), false);
  assert.equal(marked('camera', ['trigger', 'stop']), false);
});

test('a drop box is marked for its lid, and a lock that locks is not', () => {
  const lid = (actions: readonly string[]): boolean =>
    capabilitiesFor(
      { details: [{ capability: 'lock', reads: [], actions: actions.map((name) => ({ name, args: [] })) }] as never },
      'camera',
    ).capabilities.includes('eufy_lid');
  assert.equal(lid(['unlock']), true);
  assert.equal(lid(['lock', 'unlock']), false);
});

test('a mower’s battery is Homey’s own, and the generated row it replaced is taken off', () => {
  const { capabilities } = capabilitiesFor(
    { details: [{ capability: 'mower', reads: [{ property: 'battery', type: 'number', kind: 'percent' }], actions: [] }] as never },
    'mower',
  );
  assert.ok(capabilities.includes('measure_battery'));
  assert.deepEqual(withheldInstalled(['eufy_mower_battery', 'measure_battery']), ['eufy_mower_battery']);
});

// ── the standalone marker ──

test('a camera that is its own station is marked standalone', () => {
  for (const tile of ['camera', 'doorbell'] as const) {
    const { capabilities, bindings } = capabilitiesFor({ details: [cameraDetail(['live'])] }, tile, undefined, true);
    assert.ok(capabilities.includes(STANDALONE_CAPABILITY), `no standalone marker on the ${tile} tile`);
    assert.equal(bindings.has(STANDALONE_CAPABILITY), false, 'the marker was given a property binding');
  }
});

test('a camera behind a HomeBase, or one whose station is unknown, gets no standalone marker', () => {
  // Unknown is not a yes: a marker installed on a guess would offer a restart the SDK then refuses.
  for (const standalone of [false, undefined]) {
    const { capabilities } = capabilitiesFor({ details: [cameraDetail(['live'])] }, 'camera', undefined, standalone);
    assert.equal(capabilities.includes(STANDALONE_CAPABILITY), false, `marked with standalone=${standalone}`);
  }
});

test('the standalone marker stays on the camera tiles, where the restart card is', () => {
  // A HomeBase is its own station too, and so is a standalone sensor; neither tile has a card that
  // reads the marker, so carrying it would be an id with nothing behind it.
  for (const tile of ['station', 'sensor'] as const) {
    const { capabilities } = capabilitiesFor({ details: [cameraDetail(['live'])] }, tile, undefined, true);
    assert.equal(capabilities.includes(STANDALONE_CAPABILITY), false, `marked on the ${tile} tile`);
  }
});

test('a setable capability Homey kept from the last run is listened to before it is bound', () => {
  const definitions = JSON.parse(readFileSync(new URL('../app.json', import.meta.url), 'utf8')).capabilities;
  const installed = ['eufy_camera_streamingquality', 'onoff', 'measure_battery', 'eufy_snapshot'];
  assert.deepEqual(awaitedWrites(installed, definitions), ['eufy_camera_streamingquality', 'onoff']);
});

test('a capability nothing defines as setable gets no listener', () => {
  assert.deepEqual(awaitedWrites(['eufy_camera_streamingquality', 'measure_battery'], {}), []);
  assert.deepEqual(awaitedWrites(['eufy_camera_streamingquality'], undefined), []);
});

// ── per-product option domains ──

const quality = (labels: Record<string, string>) => ({
  details: [
    {
      capability: 'camera',
      accessor: 'camera',
      reads: [{ accessor: 'streamingQuality', property: 'streamingQuality', type: 'number', writable: true, labels }],
      actions: [],
    },
  ],
});

test('a per-product domain installs the variant naming exactly the options this device lists', () => {
  // A doorbell's description lists Auto, Low, Middle and High; the base picker names every tier any product has.
  const labels = { 0: 'Auto', 8: 'Low', 9: 'Middle', 10: 'High' };
  const { capabilities } = capabilitiesFor(quality(labels), 'doorbell');
  assert.ok(capabilities.includes('eufy_camera_streamingquality_0_8_9_10'), capabilities.join(', '));
  assert.ok(!capabilities.includes('eufy_camera_streamingquality'));
});

test('a per-product domain no product list covers keeps the base picker', () => {
  // No product lists both 3 and 14; only the whole domain names them together.
  assert.equal(productVariantId('camera', 'streamingQuality', ['3', '14']), 'eufy_camera_streamingquality');
});

test('a siren gets the volume levels its own description lists, by the value it stores', () => {
  assert.equal(productVariantId('siren', 'sirenVolume', ['0', '5']), 'eufy_siren_sirenvolume_0_5');
  assert.equal(productVariantId('siren', 'sirenVolume', ['1', '2', '3']), 'eufy_siren_sirenvolume_1_2_3');
});

test('a product listing every option of a per-product domain takes the base picker, and that is a match', () => {
  const all = Object.keys(PRODUCT_OPTIONS['camera.notificationStyle']!);
  assert.equal(productVariantId('camera', 'notificationStyle', all), 'eufy_camera_notificationstyle');
  const { capabilities, unmatched } = capabilitiesFor(quality(PRODUCT_OPTIONS['camera.streamingQuality']!), 'doorbell');
  assert.ok(capabilities.includes('eufy_camera_streamingquality'), capabilities.join(', '));
  assert.deepEqual(unmatched, []);
});

test('a property a product types bool takes an Off/On picker, as the SDK reads it', () => {
  for (const property of ['nightVision', 'watermark']) {
    const set = productVariants('camera', property).find((v) => v.values.join(',') === '0,1');
    assert.deepEqual(set?.labels, { 0: 'Off', 1: 'On' }, property);
    assert.equal(productVariantId('camera', property, ['0', '1']), set?.id);
  }
});

test('a per-product variant answers to its base, and replaces the base installed before it', () => {
  const variant = 'eufy_camera_streamingquality_0_8_9_10';
  assert.equal(variantBaseOf(variant), 'eufy_camera_streamingquality');
  assert.deepEqual(supersededVariants(['eufy_camera_streamingquality'], [variant]), ['eufy_camera_streamingquality']);
});

test('two options of one list labelled alike take the names the product\'s other identifier gives them', () => {
  // 101 and 102 are both `night_vision_infrared` in the newer list; the older one names raw 3 and raw 1.
  const set = productVariants('camera', 'nightVision').find((v) => v.values.join(',') === '100,101,102');
  assert.deepEqual(set?.labels, { 100: 'Off', 101: 'Infrared', 102: 'Auto Night Vision' });
});

test('the whole domain prefers a product\'s text label over the most common translation key', () => {
  assert.equal(PRODUCT_OPTIONS['camera.nightVision']![11], 'Standard');
  assert.equal(PRODUCT_OPTIONS['camera.nightVision']![104], 'Standard');
});

test('a per-product list the catalog has not seen gets the smallest picker naming all its options, and is reported', () => {
  // [0, 4, 9] is no product's list in the catalog; [0, 4, 8, 9, 10] is the smallest one that names all three.
  const { capabilities, unmatched } = capabilitiesFor(quality({ 0: 'Auto', 4: '4K', 9: 'Medium' }), 'doorbell');
  assert.ok(capabilities.includes('eufy_camera_streamingquality_0_4_8_9_10'), capabilities.join(', '));
  assert.deepEqual(unmatched, ['camera.streamingQuality [0,4,9] → eufy_camera_streamingquality_0_4_8_9_10']);
});

test('a read with no option list reports it rather than silently taking the whole domain', () => {
  const { capabilities, unmatched } = capabilitiesFor(quality({}), 'doorbell');
  assert.ok(capabilities.includes('eufy_camera_streamingquality'));
  assert.deepEqual(unmatched, ['camera.streamingQuality [] → eufy_camera_streamingquality']);
});

test('a product whose description has no such setting sheds its rows at once, unless the SDK offers them', () => {
  const lists = new Set(CATALOG_GATED.members['camera.streamingQuality']);
  const without = CATALOG_GATED.products.find((p) => !lists.has(p))!;
  const withIt = [...lists][0]!;
  const installed = ['eufy_camera_streamingquality', 'eufy_camera_streamingquality_0_8_9_10', 'onoff', 'eufy_snapshot'];
  assert.deepEqual(catalogRefusedInstalled(installed, [], without), [
    'eufy_camera_streamingquality',
    'eufy_camera_streamingquality_0_8_9_10',
  ]);
  assert.deepEqual(catalogRefusedInstalled(installed, ['eufy_camera_streamingquality'], without), [
    'eufy_camera_streamingquality_0_8_9_10',
  ]);
  assert.deepEqual(catalogRefusedInstalled(installed, [], withIt), []);
  assert.deepEqual(catalogRefusedInstalled(installed, [], 'T0000'), [], 'a product the catalog has not seen');
  assert.deepEqual(catalogRefusedInstalled(installed, [], undefined), []);
});

test('the unseen window continues across a restart and is cleared once it has passed', () => {
  const now = 1_000_000_000;
  const fresh = resumeUnseenWindow(undefined, now);
  assert.equal(fresh.boundSince, now);
  assert.equal(fresh.seen.size, 0);

  const stored = unseenWindowToStore(new Set(['b', 'a']), now - 5 * 60_000, now);
  assert.deepEqual(stored, { seen: ['a', 'b'], elapsedMs: 5 * 60_000 });
  const resumed = resumeUnseenWindow(stored, now + 1);
  assert.deepEqual([...resumed.seen], ['a', 'b']);
  assert.equal(resumed.boundSince, now + 1 - 5 * 60_000);

  assert.equal(unseenWindowToStore(new Set(['a']), now - UNSEEN_AFTER_MS, now), undefined);
  assert.equal(resumeUnseenWindow({ seen: 'a', elapsedMs: 1 }, now).boundSince, now, 'a malformed store starts afresh');
});
