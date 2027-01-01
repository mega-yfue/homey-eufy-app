import { test } from 'vitest';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { CAPABILITY_MODULES, EufyMega, LockPushEvent } from '@mega-yfue/eufy-sdk';
import {
  ACTION_TITLES, ANY_DETECTION_FILTER, CLIENT_ACTIONS, CLIENT_CONDITIONS, CLIENT_TRIGGERS,
  DETECTION_EVENTS, EVENT_TITLES, PERSON_TOKEN,
  actionIdFor, anyDetectionIdFor,
  cardEventsForTile, eventCardFires, clientActionsFor, clientConditionsFor, clientTriggersFor, conditionIdFor,
  detectionCardFilter,
  EFFECT_ARG_NAME, QUICK_RESPONSE_ARG_NAME, ROOM_ARG_NAMES, SCENE_ARG_NAME, WAIT_ARG, hasAnyDetectionCard, hasTriggerCard,
  humanise, isDetection, offeredActions, titleFor, toggleCapabilitiesForTile,
  toggleActionId, toggleConditionId, triggerIdFor, valueCapabilitiesForTile, valueCardFor, valueEntered,
  IMAGE_WAIT_HINT,
  imageTriggerIdsFor,
  lockWarningOf,
} from '../lib/flow.js';
import {
  DEVICE_DOMAINS,
  capabilitiesFor,
  eventsOf,
  LOOKUPS,
  PTZ_CAPABILITY,
  STANDALONE_CAPABILITY,
  STANDARD,
  TILE_HIDDEN,
  WITHHELD,
  borrowedProperties,
  ownedProperties,
  customIdFor,
  isOfferedOnTile,
  isUnexposed,
  isWithheld,
} from '../lib/capability-map.js';
import { TILES, TILE_CAPABILITIES } from '../lib/routing.js';
import { presentedDetection } from '../lib/detection.js';

/** Every event any SDK capability emits. */
const allEvents = [
  ...new Set(
    Object.values(CAPABILITY_MODULES).flatMap((m) => (m.events ?? []).map((e) => e.emit).filter(Boolean)),
  ),
] as string[];

test('card ids are namespaced by tile, because Homey requires them unique app-wide', () => {
  assert.equal(triggerIdFor('camera', 'personDetected'), 'eufy_camera_person_detected');
  assert.notEqual(triggerIdFor('camera', 'batteryAlert'), triggerIdFor('lock', 'batteryAlert'));
});

test('card ids are valid Homey identifiers', () => {
  for (const tile of TILES) {
    for (const event of allEvents) assert.match(triggerIdFor(tile, event), /^[a-z0-9_]+$/);
    assert.match(anyDetectionIdFor(tile), /^[a-z0-9_]+$/);
  }
});

/** The events that get a card of their own — one folded into another shares that one's. */
const cardEvents = [...new Set(allEvents.map(presentedDetection))];

test('no two events collide on one id within a tile', () => {
  // Over the PRESENTED names: two detections sharing one card is what the fold is for, and two that
  // do not share one must still never land on the same id.
  for (const tile of TILES) {
    const ids = cardEvents.map((e) => triggerIdFor(tile, e));
    assert.equal(new Set(ids).size, ids.length, `collision in ${tile}`);
    assert.ok(!ids.includes(anyDetectionIdFor(tile)), 'an event collides with the generic card');
  }
});

test('a folded detection lands on the card of the one it is presented as', () => {
  assert.equal(presentedDetection('dogDetected'), 'petDetection');
  assert.equal(triggerIdFor('camera', 'dogDetected'), triggerIdFor('camera', 'petDetection'));
  assert.ok(!cardEventsForTile('camera').includes('dogDetected'), 'a folded event kept a card of its own');
  assert.ok(cardEventsForTile('camera').includes('petDetection'));
});

test('a folded detection still fires the card it was folded into', () => {
  // `fireTriggers` asks this before it fires, so answering false would drop the event entirely.
  assert.ok(hasTriggerCard('camera', 'dogDetected'));
  assert.ok(isDetection('dogDetected'), 'a folded detection is still a detection for the generic card');
});

test('every SDK event that gets a card has a hand-written title', () => {
  // A missing one still gets a card, but reads worse. This is the nudge to write it. An event folded
  // into another needs none: it has no card of its own to put one on.
  const missing = cardEvents.filter((e) => !EVENT_TITLES[e]);
  assert.deepEqual(missing, [], `events with no title: ${missing.join(', ')}`);
});

test('an unknown event still gets readable copy rather than a raw name', () => {
  assert.equal(titleFor('someFutureThing'), 'Some future thing');
  assert.equal(humanise('packageDelivered'), 'Package delivered');
});

test('detections are detections, and state changes are not', () => {
  for (const e of ['motion', 'personDetected', 'doorbellPress', 'packageTaken']) {
    assert.ok(isDetection(e), `${e} should be a detection`);
  }
  // "Something was detected" must not fire because a number moved.
  for (const e of ['batteryLevel', 'lockState', 'armingModeChanged', 'cameraEnabledChanged', 'contactState']) {
    assert.ok(!isDetection(e), `${e} should not be a detection`);
  }
});

test('every detection event is one the SDK actually emits', () => {
  for (const e of DETECTION_EVENTS) assert.ok(allEvents.includes(e), `${e} is not emitted by any capability`);
});

test('every SDK event is reachable from at least one tile', () => {
  // The scope table is hand-written; this is what stops an event becoming unreachable from Flows.
  const reachable = new Set<string>();
  for (const tile of TILES) {
    for (const cap of TILE_CAPABILITIES[tile]) {
      for (const e of (CAPABILITY_MODULES[cap]?.events ?? []).map((x) => x.emit)) if (e) reachable.add(e);
    }
  }
  for (const e of allEvents) assert.ok(reachable.has(e), `no tile can fire "${e}"`);
});

test('the generated cards match the generator', () => {
  execSync('npx tsx tools/gen-flow.ts --check');
});

test('generated cards are well-formed and match their tile', () => {
  for (const tile of TILES) {
    const file = `drivers/${tile}/driver.flow.compose.json`;
    if (!existsSync(file)) continue;
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as {
      triggers?: { id: string; title: { en: string }; tokens?: { name: string }[] }[];
      conditions?: { id: string }[];
      actions?: { id: string }[];
    };
    // A card file is written only when a tile has SOME card — but not every tile has triggers (the
    // light tile has only an action), so the file being non-empty is what matters, not triggers alone.
    const total = (parsed.triggers?.length ?? 0) + (parsed.conditions?.length ?? 0) + (parsed.actions?.length ?? 0);
    assert.ok(total > 0, `${tile} has an empty card file`);
    for (const card of parsed.triggers ?? []) {
      assert.ok(card.id.startsWith(`eufy_${tile}_`), `${card.id} is not namespaced to ${tile}`);
      assert.ok(card.title.en, `${card.id} has no title`);
    }
    const generic = (parsed.triggers ?? []).find((c) => c.id === anyDetectionIdFor(tile));
    if (generic) assert.deepEqual(generic.tokens?.map((t) => t.name), ['type']);
  }
});

test('a tile whose devices detect nothing gets no generic card', () => {
  // A lock has no detections, so "anything was detected" would be a card that can never fire.
  const lock = JSON.parse(readFileSync('drivers/lock/driver.flow.compose.json', 'utf8')) as {
    triggers: { id: string }[];
  };
  assert.ok(!lock.triggers.some((c) => c.id === anyDetectionIdFor('lock')));
});

test('the doorbell tile carries the doorbell press and the camera tile does not', () => {
  const read = (tile: string) =>
    (JSON.parse(readFileSync(`drivers/${tile}/driver.flow.compose.json`, 'utf8')) as { triggers: { id: string }[] })
      .triggers.map((c) => c.id);
  assert.ok(read('doorbell').includes(triggerIdFor('doorbell', 'doorbellPress')));
  assert.ok(!read('camera').includes(triggerIdFor('camera', 'doorbellPress')));
});

// ── which events get a card (the runtime guard) ──

test('the card-event set is exactly the events the generator wrote triggers for', () => {
  // One source of truth for both halves: the runtime fires `cardEventsForTile`, the generator writes
  // from it, so they cannot drift. Proven against the generated files. Value triggers are the other
  // half of the trigger surface — driven by a capability moving rather than by an SDK event — and are
  // held against their own table below; client triggers are the third, held against theirs.
  for (const tile of TILES) {
    const file = `drivers/${tile}/driver.flow.compose.json`;
    const valueTriggers = new Set(valueCapabilitiesForTile(tile).map((v) => v.triggerId));
    const clientTriggers = new Set(clientTriggersFor(tile).map((t) => t.id));
    const generated = existsSync(file)
      ? ((JSON.parse(readFileSync(file, 'utf8')) as { triggers?: { id: string }[] }).triggers ?? [])
          .map((c) => c.id)
          .filter((id) => id !== anyDetectionIdFor(tile) && !valueTriggers.has(id) && !clientTriggers.has(id))
      : [];
    const fromEvents = cardEventsForTile(tile).map((e) => triggerIdFor(tile, e)).sort();
    assert.deepEqual([...generated].sort(), fromEvents, `${tile} card events drift from the generated file`);
  }
});

test('the runtime guard fires only events that have a card', () => {
  // A camera really does emit `motion`, and it has a card; the SDK also emits `propertyChanged` and a
  // light emits whole-state `smartLightState` — neither is a card, so firing them would throw
  // "Invalid Flow Card ID" on every property change. The guard is what keeps that off the log.
  assert.ok(hasTriggerCard('camera', 'motion'), 'motion has a camera card');
  assert.ok(!hasTriggerCard('camera', 'propertyChanged'), 'propertyChanged is not a trigger card');
  assert.ok(!hasTriggerCard('light', 'smartLightState'), 'smartLightState is a state sync, not a card');
  // A whole-state sync `emits` is deliberately not among the events that get cards.
  assert.ok(!cardEventsForTile('light').includes('smartLightState'));
});

test('the generic detection card is guarded per tile', () => {
  assert.ok(hasAnyDetectionCard('camera'), 'a camera detects things');
  assert.ok(!hasAnyDetectionCard('lock'), 'a lock detects nothing, so has no generic card');
  // A tile with no capabilities table (should not happen) must not throw — the guard fails closed.
  assert.equal(hasTriggerCard('camera', 'someFutureEvent'), false);
});

test('eventsOf reads a capability’s own emitted events', () => {
  // `motion` emits `motion`; `smart_light` declares only `emits`, not the `events[].emit` that make
  // cards, so it contributes none.
  assert.ok(eventsOf('motion').includes('motion'));
  assert.deepEqual(eventsOf('smart_light'), []);
});

// ── actions ──

/** Every `method()` member any capability in the tile scope declares. */
const methodsIn = (cap: string): string[] =>
  Object.entries(((CAPABILITY_MODULES as Record<string, { members?: Record<string, unknown> }>)[cap]?.members) ?? {})
    .filter(([, m]) => typeof (m as { method?: unknown })?.method === 'function')
    .map(([name]) => name);

test('the vacuum tile offers resume, which Homey has no card of its own for', () => {
  const resume = offeredActions('vacuum').find((a) => a.method === 'resumeCleaning')!;
  assert.equal(resume.capability, 'vacuum_clean');
  assert.equal(resume.id, 'eufy_vacuum_resume_cleaning');
  assert.deepEqual(resume.args, [], 'a plain button');
});

test('the dock and follow commands are offered only on a robot that has the function', () => {
  const actions = offeredActions('vacuum');
  const file = JSON.parse(readFileSync('drivers/vacuum/driver.flow.compose.json', 'utf8')) as {
    actions: { id: string; $filter?: string }[];
  };
  const markers: Record<string, string | undefined> = {
    emptyDust: 'eufy_dust_dock',
    washMops: 'eufy_mop_dock',
    dryMops: 'eufy_mop_dock',
    startWashingMops: 'eufy_mop_dock',
    stopWashingMops: 'eufy_mop_dock',
    stopSmartFollow: 'eufy_smart_follow',
    stopCleaning: undefined,
    stopReturnToDock: undefined,
    startMapping: undefined,
  };
  for (const [method, marker] of Object.entries(markers)) {
    const card = actions.find((a) => a.method === method);
    assert.ok(card, `${method} has no card`);
    assert.deepEqual(card.args, [], `${method} is a plain button`);
    const filter = marker && `capabilities=${marker}`;
    assert.equal(card.filter, filter);
    assert.equal(file.actions.find((a) => a.id === card.id)?.$filter, filter, 'the filter reached the card');
  }
});

test('start, stop and dock are left to Homey’s own capability cards', () => {
  // `vacuumcleaner_state` ships `clean`, `dock` and `stop` cards, translated and highlighted, and
  // VACUUM_STATE_COMMANDS routes them to the same SDK verbs. Ours beside them would be duplicates.
  const ours = offeredActions('vacuum').map((a) => a.method);
  for (const method of ['startCleaning', 'pauseCleaning', 'returnToDock']) {
    assert.ok(methodsIn('vacuum_clean').includes(method), `${method} is not an SDK method`);
    assert.ok(!ours.includes(method), `${method} duplicates a built-in capability card`);
  }
});

test('every offered action is a verified SDK method, never a write-only guess', () => {
  // `startSpotClean`, `startCruise` and their siblings are declared `unverified` — the wire is not
  // captured, and an AIoT write is fire-and-forget, so a wrong one looks exactly like success. They
  // are value members rather than `method()` members, and this is what keeps them off the surface.
  for (const tile of TILES) {
    for (const action of offeredActions(tile).filter((a) => !a.call)) {
      assert.ok(
        methodsIn(action.capability).includes(action.method),
        `${action.capability}.${action.method} is not a method member`,
      );
    }
  }
});

test('an SDK method with no hand-written title gets no card at all', () => {
  // The gate, stated as a test: `vacuum_clean.schedules` and `.scenes` are installed methods on the
  // vacuum tile and are deliberately not offered, so a method landing in the SDK cannot appear as a
  // button nobody has named. (They ANSWER rather than act, which is exactly why they have no card.)
  const offered = offeredActions('vacuum').map((a) => `${a.capability}.${a.method}`);
  for (const method of ['schedules', 'scenes']) {
    assert.ok(methodsIn('vacuum_clean').includes(method), `${method} is not an SDK method`);
    assert.ok(!offered.includes(`vacuum_clean.${method}`), `vacuum_clean.${method} should have no card`);
  }
});

test('a mower is offered its own verbs and none of the robot vacuum\'s cards', () => {
  // The SDK reads a mower through its own `mower` capability; `vacuum_clean` never binds on one, so a
  // suction or mop card there could not fire, answer or act.
  assert.ok(!TILE_CAPABILITIES.mower.includes('vacuum_clean'));
  assert.deepEqual(
    offeredActions('mower').map((a) => [a.capability, a.id, a.args]),
    ['pause_mowing', 'resume_mowing', 'return_to_dock'].map((m) => ['mower', `eufy_mower_${m}`, []]),
  );
  assert.ok(valueCapabilitiesForTile('mower').some((c) => c.capabilityId === 'eufy_mower_cutheight'));
});

test('every title in the table is copy for a method, not a bare string left over', () => {
  for (const [key, copy] of Object.entries(ACTION_TITLES)) {
    assert.ok(copy.title?.trim(), `${key} has no title`);
  }
});

test('action card ids are valid Homey identifiers, unique within a tile and distinct across tiles', () => {
  for (const tile of TILES) {
    const ids = offeredActions(tile).map((a) => a.id);
    assert.equal(new Set(ids).size, ids.length, `collision in ${tile}`);
    for (const id of ids) assert.match(id, /^[a-z0-9_]+$/);
  }
  assert.notEqual(actionIdFor('vacuum', 'startCleaning'), actionIdFor('mower', 'startCleaning'));
});

test('no action card id collides with a trigger card id', () => {
  // Homey requires ids unique across the whole app, triggers and actions alike.
  for (const tile of TILES) {
    const triggers = new Set([...allEvents.map((e) => triggerIdFor(tile, e)), anyDetectionIdFor(tile)]);
    for (const action of offeredActions(tile)) assert.ok(!triggers.has(action.id), `${action.id} collides`);
  }
});

test('every title in the table names a method the SDK still has', () => {
  // The rename guard: a description left pointing at nothing would silently drop the card.
  const declared = new Set(
    TILES.flatMap((tile) => TILE_CAPABILITIES[tile].flatMap((cap) => methodsIn(cap).map((m) => `${cap}.${m}`))),
  );
  for (const key of Object.keys(ACTION_TITLES)) assert.ok(declared.has(key), `${key} is not an SDK method`);
});

test('every generated action card has a title', () => {
  for (const tile of TILES) {
    const file = `drivers/${tile}/driver.flow.compose.json`;
    if (!existsSync(file)) continue;
    const actions = (JSON.parse(readFileSync(file, 'utf8')) as { actions?: { id: string; title: { en: string } }[] })
      .actions ?? [];
    for (const card of actions) assert.ok(card.title.en, `${card.id} has no title`);
  }
});

// ── action arguments ──

test('the alarm card asks which alarm to sound, and for how long', () => {
  // `siren.trigger` takes the alarm types to sound and is on every tile whose devices have a siren. See
  // `ARG_DOMAINS` in lib/capability-map. Optional: a migrated Flow has no type saved.
  for (const tile of ['camera', 'doorbell'] as const) {
    const card = offeredActions(tile).find((a) => a.method === 'trigger')!;
    assert.equal(card.capability, 'siren', `${tile} has no siren trigger card`);
    assert.deepEqual(card.args, [
      {
        name: 'types',
        type: 'dropdown',
        title: { en: 'Alarm' },
        required: false,
        values: [
          { id: '0', label: { en: 'Sound' } },
          { id: '1', label: { en: 'Light' } },
          { id: '2', label: { en: 'Sound and light' } },
          { id: '3', label: { en: 'HomeBase siren' } },
        ],
      },
      { name: 'seconds', type: 'number', title: { en: 'For how long (seconds)' }, min: 1 },
    ]);
  }
});

test('a HomeBase alarm card asks only for how long: it has one siren', () => {
  const card = offeredActions('station').find((a) => a.method === 'trigger')!;
  assert.deepEqual(card.args.map((a) => a.name), ['seconds']);
});

test('the station alarm cards are kept off a chime that has no alarm command', () => {
  const cards = offeredActions('station').filter((a) => a.capability === 'siren');
  assert.deepEqual(cards.map((a) => a.method).sort(), ['stop', 'trigger']);
  for (const card of cards) assert.equal(card.filter, 'capabilities=eufy_station_alarm', card.id);
});

test('a card that takes an argument carries the sentence Homey’s verified level requires', () => {
  for (const tile of TILES) {
    for (const action of offeredActions(tile)) {
      if (!action.args.length) continue;
      assert.ok(action.titleFormatted, `${action.id} takes arguments but has no titleFormatted`);
      for (const arg of action.args) {
        assert.ok(
          action.titleFormatted!.includes(`[[${arg.name}]]`),
          `${action.id}'s sentence does not place [[${arg.name}]]`,
        );
      }
    }
  }
});

test('an argument renders as the control its kind calls for', () => {
  const types = offeredActions('camera').find((a) => a.method === 'trigger')!.args[0]!;
  assert.equal(types.type, 'dropdown', 'an argument with a stated domain is a dropdown');
  const on = offeredActions('vacuum').find((a) => a.method === 'locate')!.args[0]!;
  assert.equal(on.type, 'checkbox', 'a `boolean` kind is a checkbox');
});

test('a cleaning-intensity option reads as the vendor app names it', () => {
  const card = offeredActions('vacuum').find((a) => a.method === 'setCleanParam')!;
  const extent = card.args.find((a) => a.name === 'cleanExtent')!;
  assert.deepEqual(
    extent.values?.map((v) => [v.id, v.label.en]),
    [['normal', 'Normal'], ['narrow', 'Deep'], ['quick', 'Quick']],
  );
});

test('an argument’s name is the key its value arrives under', () => {
  // Homey hands the run listener `{ device, ...args }` keyed by `name`, and `actionArguments`
  // positions them by the same name. A rendered name that is not the SDK's would silently drop.
  for (const tile of TILES) {
    for (const action of offeredActions(tile).filter((a) => !a.call)) {
      const args =
        (
          CAPABILITY_MODULES as Record<string, { members?: Record<string, { args?: { name: string; optional?: boolean }[] }> }>
        )[action.capability]?.members?.[action.method]?.args ?? [];
      // A stepped action's repeat count, a timed action's duration and a catalog pick's raw ids are the
      // app's own, not SDK method arguments — exclude them.
      const own = new Set([action.repeat, action.timed, action.rawArg, ...(action.rawArgs ?? [])]);
      const rendered = action.args.map((a) => a.name).filter((n) => !own.has(n));
      // The card names the SDK's arguments in order, and may leave off only trailing optional ones,
      // or one the runtime fills in.
      assert.deepEqual(rendered, args.slice(0, rendered.length).map((a) => a.name), `${action.id} renders the wrong argument names`);
      const filledIn = tile === 'station' ? ACTION_TITLES[`${action.capability}.${action.method}`]?.station?.omit : undefined;
      assert.ok(args.slice(rendered.length).every((a) => a.optional || a.name === filledIn), `${action.id} leaves off a required argument`);
    }
  }
});

test('the stop card stays a plain button', () => {
  const stop = offeredActions('station').find((a) => a.method === 'stop')!;
  assert.deepEqual(stop.args, []);
  assert.equal(stop.titleFormatted, undefined);
});

// ── operations that are not capabilities ──

test('the station tile can restart a HomeBase', () => {
  const reboot = clientActionsFor('station').find((a) => a.method === 'reboot')!;
  assert.equal(reboot.id, 'eufy_station_reboot');
  assert.ok(reboot.hint, 'a card that takes the hub offline should say so');
});

test('restart is offered on the station tile and the two camera tiles only', () => {
  // The SDK restarts a HomeBase or a camera that is its own station, and refuses everything else.
  const restartTiles = ['station', 'camera', 'doorbell'];
  for (const tile of TILES) {
    if (restartTiles.includes(tile)) continue;
    assert.ok(!clientActionsFor(tile).some((a) => a.method === 'reboot'), `${tile} should not offer restart`);
  }
  assert.deepEqual(clientActionsFor('station').map((a) => a.method), ['reboot']);
});

test('a camera\'s restart card is offered only on a camera that is its own station', () => {
  // The restart goes to the station that owns the P2P session, so the SDK refuses a camera attached to
  // a HomeBase rather than restart the base. The marker keeps the card off those cameras entirely.
  for (const tile of ['camera', 'doorbell'] as const) {
    const reboot = clientActionsFor(tile).find((a) => a.method === 'reboot');
    assert.ok(reboot, `the ${tile} tile should offer restart`);
    assert.equal(reboot!.id, actionIdFor(tile, 'reboot'));
    assert.equal(reboot!.target, 'client', 'the restart is the SDK client\'s, as the HomeBase one is');
    assert.equal(reboot!.filter, `capabilities=${STANDALONE_CAPABILITY}`, `${reboot!.id} is offered on every device`);
    const file = JSON.parse(readFileSync(`drivers/${tile}/driver.flow.compose.json`, 'utf8')) as {
      actions: { id: string; $filter?: string }[];
    };
    assert.equal(file.actions.find((a) => a.id === reboot!.id)?.$filter, reboot!.filter, 'the filter reached the card');
  }
  assert.equal(clientActionsFor('station').find((a) => a.method === 'reboot')!.filter, undefined);
});

test('a station\'s guard-mode cards are offered only on a station that has the mode control', () => {
  // The picker is installed from what the SDK describes for that unit; the cards are declared per
  // driver. Reported from the field: mode cards on a HomeBase S1 Pro whose tile had no mode control.
  const mode = valueCapabilitiesForTile('station').find((v) => v.capabilityId === 'eufy_arming_armingmode');
  assert.ok(mode, 'the station tile should offer guard-mode cards');
  assert.equal(mode!.filter, 'capabilities=eufy_arming_armingmode');
  const file = JSON.parse(readFileSync('drivers/station/driver.flow.compose.json', 'utf8')) as Record<
    'triggers' | 'conditions' | 'actions',
    { id: string; $filter?: string }[]
  >;
  const cards = [
    file.actions.find((c) => c.id === mode!.actionId),
    file.conditions.find((c) => c.id === mode!.conditionId),
    file.triggers.find((c) => c.id === mode!.triggerId),
  ];
  for (const card of cards) assert.equal(card?.$filter, mode!.filter, 'the filter reached every guard-mode card');
});

test('a client action’s id collides with nothing else in its tile', () => {
  for (const tile of TILES) {
    const taken = new Set([
      ...allEvents.map((e) => triggerIdFor(tile, e)),
      anyDetectionIdFor(tile),
      ...offeredActions(tile).map((a) => a.id),
    ]);
    for (const action of clientActionsFor(tile)) assert.ok(!taken.has(action.id), `${action.id} collides`);
  }
});

test('every client-target action is a method the SDK client actually has', () => {
  // Nothing generated checks this table, so this is the check: an operation that claims to live on
  // the client must exist there. A `device` target is this app's own work and has nothing to check.
  for (const action of CLIENT_ACTIONS.filter((a) => a.target === 'client')) {
    assert.equal(typeof (EufyMega.prototype as unknown as Record<string, unknown>)[action.method], 'function',
      `EufyMega has no ${action.method}()`);
  }
});

test('taking a snapshot is a card, on the tiles that have a camera', () => {
  // On demand, deliberately. Homey calls an image's producer whenever it renders the tile, so a
  // producer that captured live would open a P2P stream every time a dashboard drew the camera.
  for (const tile of ['camera', 'doorbell'] as const) {
    const card = clientActionsFor(tile).find((a) => a.method === 'snapshot');
    assert.ok(card, `${tile} should offer a snapshot card`);
    assert.equal(card!.target, 'device');
    assert.equal(card!.id, `eufy_${tile}_snapshot`);
  }
  // Nothing else has a camera to point at.
  for (const tile of TILES.filter((t) => t !== 'camera' && t !== 'doorbell')) {
    assert.ok(!clientActionsFor(tile).some((a) => a.method === 'snapshot'), `${tile} should not offer one`);
  }
});

test('every generated action card is one of the three tables, and nothing else', () => {
  for (const tile of TILES) {
    const file = `drivers/${tile}/driver.flow.compose.json`;
    if (!existsSync(file)) continue;
    const actions = (JSON.parse(readFileSync(file, 'utf8')) as { actions?: { id: string }[] }).actions ?? [];
    const expected = [
      ...offeredActions(tile).map((a) => a.id),
      ...clientActionsFor(tile).map((a) => a.id),
      ...toggleCapabilitiesForTile(tile).flatMap((t) => t.actionId ?? []),
      ...valueCapabilitiesForTile(tile).flatMap((v) => v.actionId ?? []),
    ].sort();
    assert.deepEqual(actions.map((a) => a.id), expected, `${tile} action cards are stale`);
  }
});

// ── pan and tilt ──

test('a camera and a doorbell both get the four pan/tilt cards, each with a step count', () => {
  for (const tile of ['camera', 'doorbell'] as const) {
    const ptz = offeredActions(tile).filter((a) => a.capability === 'ptz' && a.method !== 'rotate360' && !a.call);
    assert.deepEqual(ptz.map((a) => a.method).sort(), ['down', 'left', 'right', 'up'], tile);
    for (const card of ptz) {
      // The SDK verb moves one step; the card carries a repeat count the runtime applies.
      assert.deepEqual(card.args.map((a) => a.name), ['steps'], `${card.id} should take a step count`);
      assert.equal(card.args[0]!.type, 'number');
      assert.equal(card.repeat, 'steps', `${card.id} should repeat on its step count`);
      assert.ok(card.titleFormatted?.includes('[[steps]]'), `${card.id} sentence must place the count`);
      assert.match(card.id, new RegExp(`^eufy_${tile}_`));
    }
  }
});

test('a camera and a doorbell both get the 360 sweep card, a plain button with no step count', () => {
  for (const tile of ['camera', 'doorbell'] as const) {
    const card = offeredActions(tile).find((a) => a.capability === 'ptz' && a.method === 'rotate360');
    assert.ok(card, `${tile} has no rotate360 card`);
    assert.equal(card.title, 'Turn 360 (Room scan)');
    assert.deepEqual(card.args, [], `${card.id} should take no argument`);
    assert.equal(card.repeat, undefined, `${card.id} should not repeat`);
  }
});

test('the pan/tilt cards are offered only on a device that can move', () => {
  // The bug this filter exists for: a Flow card is declared statically per DRIVER, so *Tilt up* sat
  // in the picker for every wired doorbell and every fixed floodlight cam in the tile. A device
  // argument can be narrowed by CAPABILITY and by nothing else, which is what the marker is.
  for (const tile of ['camera', 'doorbell'] as const) {
    const cards = offeredActions(tile).filter((a) => !a.call);
    for (const card of cards.filter((a) => a.capability === 'ptz')) {
      assert.equal(card.filter, `capabilities=${PTZ_CAPABILITY}`, `${card.id} is offered on every device`);
    }
    // Nothing else claims one: a filter naming a capability no device carries is a card that can
    // never be completed, which is worse than one offered too widely.
    for (const card of cards.filter((a) => a.capability !== 'ptz')) {
      assert.equal(card.filter, undefined, `${card.id} narrowed its device argument`);
    }
    // And it reaches the generated file, as the `$filter` Homey Compose merges into the driver's own.
    const file = JSON.parse(readFileSync(`drivers/${tile}/driver.flow.compose.json`, 'utf8')) as {
      actions: { id: string; $filter?: string }[];
    };
    const filtered = file.actions
      .filter((a) => a.$filter === `capabilities=${PTZ_CAPABILITY}`)
      .map((a) => a.id)
      .sort();
    assert.deepEqual(
      filtered,
      ['down', 'left', 'preset', 'right', 'rotate360', 'up'].map((m) => actionIdFor(tile, m)).sort(),
      tile,
    );
  }
});

test('the pan/tilt cards say which axis they move', () => {
  const titles = new Map(offeredActions('camera').map((a) => [a.method, a.title]));
  assert.deepEqual(
    ['left', 'right', 'up', 'down'].map((m) => titles.get(m)),
    ['Pan left', 'Pan right', 'Tilt up', 'Tilt down'],
  );
});

test('rotate is not offered beside them', () => {
  // `rotate(direction, zoom)` drives the same wire as the four above with the direction as an
  // argument — a fifth card doing what four already do. Left out on purpose, not for want of a way.
  assert.ok(methodsIn('ptz').includes('rotate'));
  assert.ok(!offeredActions('camera').some((a) => a.method === 'rotate'));
});

test('every card this app lays out itself is narrowed, and places all its arguments', () => {
  for (const tile of TILES) {
    for (const card of offeredActions(tile).filter((a) => a.call)) {
      assert.match(card.filter ?? '', /^capabilities=/, `${card.id} is offered on every device`);
      for (const { name } of card.args) assert.ok(card.titleFormatted!.includes(`[[${name}]]`), `${card.id} leaves out ${name}`);
    }
  }
});

test('those cards make the arguments the SDK method takes', () => {
  const made = (tile: Tile, method: string, values: Record<string, unknown>) =>
    offeredActions(tile).find((a) => a.method === method && a.call)!.call!(values);
  assert.deepEqual(made('camera', 'preset', { position: { id: 2, name: 'Position 1' } }), [2]);
  assert.deepEqual(made('camera', 'zoom', { zoom: 2 }), [2]);
  assert.deepEqual(made('light', 'setColorRgbcw', { red: 0, green: 0, blue: 0, warmWhite: 255, coldWhite: 128 }), [
    { red: 0, green: 0, blue: 0, warmWhite: 255, coldWhite: 128 },
  ]);
  assert.deepEqual(made('camera', 'setAutoSpotlight', { state: 'on', brightness: 60, seconds: 30 }), [true, { brightness: 60, time: 30 }]);
  assert.deepEqual(made('camera', 'setRecordingMode', { mode: '1' }), [1]);
  assert.deepEqual(made('camera', 'unlock', {}), []);
  assert.deepEqual(made('lock', 'setAutoLock', { state: 'off' }), [false]);
  assert.deepEqual(made('lock', 'setAutoLock', { state: 'on', seconds: 30 }), [true, 30]);
  assert.deepEqual(made('sensor', 'setOpenAlert', { state: 'on', minutes: '15' }), [true, 15]);
  assert.deepEqual(made('lock', 'addPasscode', { name: ' Guest ', code: '13572468', when: 'once' }), ['Guest', '13572468', { once: true }]);
  assert.deepEqual(made('lock', 'addPasscode', { name: 'Guest', code: '13572468', when: 'always' }), ['Guest', '13572468']);
  const card = (id: string, values: Record<string, unknown>) => offeredActions('lock').find((a) => a.id === id)!.call!(values);
  const guest = { name: 'Guest', code: '13572468' };
  assert.deepEqual(card('eufy_lock_add_passcode_time_span', { ...guest, from: '03-02-2027', fromTime: '09:00', until: '05-02-2027', untilTime: '17:30' }), [
    'Guest',
    '13572468',
    { starts: '2027-02-03T09:00', ends: '2027-02-05T17:30' },
  ]);
  assert.deepEqual(card('eufy_lock_add_passcode_weekdays', { ...guest, days: ['tuesday', 'friday'], from: '03-02-2027', until: '31-12-2027' }), [
    'Guest',
    '13572468',
    { starts: '2027-02-03', ends: '2027-12-31', days: ['tuesday', 'friday'] },
  ]);
  const passcode = { id: '000C', name: 'Guest', shortUserId: '0007' };
  assert.deepEqual(made('lock', 'changePasscode', { passcode, code: '24681357' }), ['000C', '24681357']);
  assert.deepEqual(made('lock', 'deleteUser', { passcode }), ['0007']);
});

test('the pan/tilt step count is a bounded number, and only the pan/tilt cards repeat', () => {
  const left = offeredActions('camera').find((a) => a.method === 'left')!;
  const steps = left.args.find((a) => a.name === 'steps')!;
  assert.equal(steps.min, 1, 'at least one step');
  assert.ok((steps.max ?? 0) >= 1 && steps.max! <= 50, 'a sane upper bound');
  // A non-stepped action (the alarm) carries its SDK argument and no repeat.
  const siren = offeredActions('camera').find((a) => a.method === 'trigger')!;
  assert.equal(siren.repeat, undefined, 'the alarm is not a repeated step');
  assert.ok(!siren.args.some((a) => a.name === 'steps'));
});

// ── toggle capabilities (writable booleans) ──

test('every writable-boolean toggle gets a set action and an is condition, shown or hidden alike', () => {
  // The six shown as buttons and the settings hidden from the tile both get the same pair of cards —
  // the whole point of the change: a hidden toggle is still fully controllable from a Flow. A boolean
  // the device only REPORTS gets the condition alone; see the read-only spec at the end of this file.
  const camera = toggleCapabilitiesForTile('camera');
  const byId = new Map(camera.map((t) => [t.capabilityId, t]));
  assert.ok(byId.get('eufy_camera_statusled')?.hidden === false, 'status LED is a shown button');
  assert.ok(byId.get('eufy_light_light')?.hidden === false, 'the floodlight is a shown button');
  assert.ok(byId.get('eufy_motion_motiondetection')?.hidden === true, 'motion detection is hidden');
  for (const toggle of camera) {
    if (toggle.actionId) assert.equal(toggle.actionId, toggleActionId('camera', toggle.capabilityId));
    assert.equal(toggle.conditionId, toggleConditionId('camera', toggle.capabilityId));
  }
  assert.ok(byId.get('eufy_camera_statusled')?.actionId, 'a writable toggle lost its set card');
});

test('a withheld boolean gets no toggle card, and a standard one is left to Homey', () => {
  const ids = new Set(toggleCapabilitiesForTile('camera').map((t) => t.capabilityId));
  // Withheld entirely — no capability on the device, so no card.
  assert.ok(!ids.has('eufy_camera_imageflipped'), 'a withheld boolean has no toggle card');
  assert.ok(!ids.has('eufy_light_spotlightenabled'));
  // Privacy is a write-only burst with no per-device support signal — withheld like the sibling plugin.
  assert.ok(!ids.has('eufy_camera_privacy'), 'privacy has no toggle card');
  // The RTSP publish switch is this app's own machinery, not a control: lib/rtsp-video.ts publishes a
  // camera when somebody opens its tile and withdraws it a minute after the last viewer leaves. A
  // second hand on that switch turns a camera on for nobody (the sweeper then withdraws it under the
  // person who pressed it) or kills a stream the app believes it is serving — and the reading it
  // would show is the station's start-of-stream announcement, which stays lit long after the
  // publication is gone.
  assert.ok(!ids.has('eufy_rtsp_rtspstream'), 'the RTSP publish switch is not a user control');
  // `camera.enabled` maps to Homey's `onoff`, which brings its own richer cards.
  assert.ok(!ids.has('eufy_camera_enabled'));
});

test('vacuum shows only its two writable toggles as buttons', () => {
  // `hidden` is about the TILE, and a read-only boolean is not hidden from it — the robot reports a
  // dozen of them and they render as sensors. What must stay at two is the set of buttons, which is
  // the set of booleans the robot can actually be told to change.
  const vacuum = toggleCapabilitiesForTile('vacuum');
  const buttons = vacuum.filter((t) => !t.hidden && t.actionId).map((t) => t.capabilityId).sort();
  assert.deepEqual(buttons, ['eufy_suction_boostiq', 'eufy_vacuum_clean_power']);
});

test('toggle card ids are tile-namespaced, valid, and never collide with an action or trigger', () => {
  for (const tile of TILES) {
    const toggleIds = toggleCapabilitiesForTile(tile).flatMap((t) => [...(t.actionId ? [t.actionId] : []), t.conditionId]);
    for (const id of toggleIds) {
      assert.match(id, /^[a-z0-9_]+$/, `${id} is not a safe id`);
      assert.ok(id.startsWith(`eufy_${tile}_`), `${id} is not namespaced to ${tile}`);
    }
    assert.equal(new Set(toggleIds).size, toggleIds.length, `collision within ${tile}`);
    const taken = new Set([
      ...allEvents.map((e) => triggerIdFor(tile, e)),
      anyDetectionIdFor(tile),
      ...offeredActions(tile).map((a) => a.id),
      ...clientActionsFor(tile).map((a) => a.id),
    ]);
    for (const id of toggleIds) assert.ok(!taken.has(id), `${id} collides with another card`);
  }
});

test('the same capability on camera and doorbell gets distinct app-wide card ids', () => {
  // Homey requires ids unique across the whole app; camera and doorbell share the audio capability.
  const cam = toggleActionId('camera', 'eufy_audio_audiorecording');
  const bell = toggleActionId('doorbell', 'eufy_audio_audiorecording');
  assert.notEqual(cam, bell);
  assert.equal(cam, 'eufy_camera_audio_audiorecording_set');
});

test('every generated condition card is a toggle, a value or a client condition, and nothing else', () => {
  for (const tile of TILES) {
    const file = `drivers/${tile}/driver.flow.compose.json`;
    if (!existsSync(file)) continue;
    const conditions = (JSON.parse(readFileSync(file, 'utf8')) as { conditions?: { id: string; title: { en: string } }[] })
      .conditions ?? [];
    const toggles = new Set(toggleCapabilitiesForTile(tile).map((t) => t.conditionId));
    const clients = new Set(clientConditionsFor(tile).map((c) => c.id));
    const expected = [
      ...toggles,
      ...valueCapabilitiesForTile(tile).flatMap((v) => v.conditionId ?? []),
      ...clients,
    ].sort();
    assert.deepEqual(conditions.map((c) => c.id).sort(), expected, `${tile} condition cards are stale`);
    // Every condition inverts, and which words it inverts says what kind of question it asks: a
    // toggle flips on/off, a named domain flips the match against its own dropdown, and a number
    // flips the side of a threshold. One card each covers both directions.
    const domains = new Set(
      valueCapabilitiesForTile(tile).filter((v) => v.values?.length).flatMap((v) => v.conditionId ?? []),
    );
    for (const card of conditions) {
      // A client condition writes its own sentence, so it names its own inversion rather than taking
      // one from a pattern; the only rule left is that it HAS one.
      if (clients.has(card.id)) {
        assert.match(card.title.en, /!\{\{[^|]+\|[^}]+\}\}/, `${card.id} has no inversion`);
        continue;
      }
      const inversion = toggles.has(card.id)
        ? '!{{on|off}}'
        : domains.has(card.id)
          ? '!{{is|is not}}'
          : '!{{above|below}}';
      assert.ok(card.title.en.includes(inversion), `${card.id} has no inversion (expected ${inversion})`);
    }
  }
});

// ── waiting for the Event image ──

test('the camera tiles can wait for the picture a detection is bringing', () => {
  // A detection fires before its thumbnail has been downloaded, so a Flow that attaches the Event
  // image straight after the trigger attaches the previous event's picture. This is the card that
  // holds the Flow until the new one is there.
  for (const tile of ['camera', 'doorbell'] as const) {
    const card = clientConditionsFor(tile).find((c) => c.question === 'eventImage');
    assert.ok(card, `${tile} should offer the Event-image card`);
    assert.equal(card!.id, conditionIdFor(tile, 'eventImage'));
    assert.deepEqual(card!.args.map((a) => a.name), [WAIT_ARG]);
    // Homey's `verified` level refuses a card that takes an argument without placing it.
    assert.ok(card!.titleFormatted.includes(`[[${WAIT_ARG}]]`), 'the sentence should place its argument');
    assert.ok(card!.hint, 'a card whose whole point is a wait should say what it waits for');
  }
  // Nothing else has an Event image to wait for.
  for (const tile of TILES.filter((t) => t !== 'camera' && t !== 'doorbell')) {
    assert.equal(clientConditionsFor(tile).length, 0, `${tile} should offer no client condition`);
  }
});

test('the detected-person conditions are offered where the known-person trigger is', () => {
  for (const tile of ['camera', 'doorbell'] as const) {
    for (const question of ['detectedPerson', 'detectedPersonContains'] as const) {
      const card = clientConditionsFor(tile).find((c) => c.question === question)!;
      assert.equal(card.id, conditionIdFor(tile, question));
      assert.equal(card.filter, detectionCardFilter('personDetected'));
      assert.ok(card.titleFormatted.includes(`[[${card.args[0]!.name}]]`));
    }
  }
});

test('every detection trigger on a camera tile points at the Event-image wait setting, and nothing else does', () => {
  for (const tile of TILES) {
    const file = `drivers/${tile}/driver.flow.compose.json`;
    if (!existsSync(file)) continue;
    const triggers = (JSON.parse(readFileSync(file, 'utf8')) as {
      triggers?: { id: string; args?: unknown[]; hint?: { en: string } }[];
    }).triggers ?? [];
    const waiting = new Set(imageTriggerIdsFor(tile));
    if (tile === 'camera' || tile === 'doorbell') {
      assert.ok(waiting.has(anyDetectionIdFor(tile)), `${tile}: "Anything was detected" should point at the setting`);
      assert.ok(waiting.has(triggerIdFor(tile, 'personDetected')), `${tile}: the person card should point at the setting`);
      assert.ok(!waiting.has(triggerIdFor(tile, 'batteryAlert')), `${tile}: a battery alert brings no picture`);
    } else {
      assert.equal(waiting.size, 0, `${tile} has no Event image to wait for`);
    }
    for (const card of triggers) {
      const points = card.hint?.en.endsWith(IMAGE_WAIT_HINT) ?? false;
      assert.equal(points, waiting.has(card.id), `${card.id}: the hint should name the setting on exactly the waiting cards`);
      // The wait is a setting so the card's sentence stays the detection alone.
      if (waiting.has(card.id)) assert.equal(card.args, undefined, `${card.id}: a detection card takes no argument`);
    }
  }
});

test('a client condition’s id collides with nothing else in its tile', () => {
  for (const tile of TILES) {
    const taken = new Set([
      ...toggleCapabilitiesForTile(tile).map((t) => t.conditionId),
      ...valueCapabilitiesForTile(tile).flatMap((v) => v.conditionId ?? []),
    ]);
    for (const condition of clientConditionsFor(tile)) {
      assert.ok(!taken.has(condition.id), `${condition.id} collides`);
    }
  }
  // And app-wide: Homey resolves a condition card by id alone.
  const ids = CLIENT_CONDITIONS.map((c) => c.id);
  assert.equal(new Set(ids).size, ids.length, 'two client conditions share an id');
});

// ── light effects ──

test('the light tile offers a play-effect card backed by a live autocomplete', () => {
  const effect = offeredActions('light').find((a) => a.method === 'setEffect');
  assert.ok(effect, 'the light tile should offer setEffect');
  assert.equal(effect!.capability, 'smart_light');
  assert.equal(effect!.id, 'eufy_light_set_effect');
  // The SDK publishes no argument for setEffect (its catalog exists only at runtime), so the app
  // supplies the control itself and passes it straight to the method — marked by `rawArg`, not `repeat`.
  assert.equal(effect!.rawArg, EFFECT_ARG_NAME, 'the effect id is a raw pass-through argument');
  assert.equal(effect!.repeat, undefined, 'an effect is not a repeated step');
  assert.deepEqual(effect!.args.map((a) => a.name), [EFFECT_ARG_NAME]);
  const arg = effect!.args[0]!;
  // Autocomplete, not a number field: the user picks an effect by name from the live eufy catalog,
  // never an opaque id, and the driver fills the list from the SDK's `listLightEffects`.
  assert.equal(arg.type, 'autocomplete', 'the effect is picked from a live catalog');
  assert.equal(effect!.autocomplete, 'lightEffects', 'the arg is filled from the light-effect catalog');
  assert.ok(effect!.titleFormatted?.includes(`[[${EFFECT_ARG_NAME}]]`), 'the sentence places the choice');
});

// ── cleaning scenes ──

test('the vacuum tile offers a run-scene card backed by the robot\'s own scene list', () => {
  const scene = offeredActions('vacuum').find((a) => a.method === 'startScene');
  assert.ok(scene, 'the vacuum tile should offer startScene');
  assert.equal(scene!.capability, 'vacuum_clean');
  assert.equal(scene!.id, 'eufy_vacuum_start_scene');
  // Same shape as the light effect: the SDK takes a bare id and publishes no argument for it, so the
  // app renders the control and passes the choice straight through.
  assert.equal(scene!.rawArg, SCENE_ARG_NAME, 'the scene id is a raw pass-through argument');
  assert.equal(scene!.repeat, undefined, 'a scene is not a repeated step');
  assert.deepEqual(scene!.args.map((a) => a.name), [SCENE_ARG_NAME]);
  assert.equal(scene!.args[0]!.type, 'autocomplete', 'the scene is picked from the robot\'s own list');
  // A DIFFERENT catalog from the light gallery, and that distinction is the point: this one is read off
  // the device, so the driver has to ask the card's device rather than the app.
  assert.equal(scene!.autocomplete, 'vacuumScenes', 'the arg is filled from the robot, not the account');
  assert.notEqual(scene!.autocomplete, offeredActions('light').find((a) => a.method === 'setEffect')?.autocomplete);
  assert.ok(scene!.titleFormatted?.includes(`[[${SCENE_ARG_NAME}]]`), 'the sentence places the choice');
});

// ── room cleaning ──

test('the vacuum tile offers a clean-rooms card with up to three rooms picked from the robot\'s map', () => {
  const clean = offeredActions('vacuum').find((a) => a.method === 'cleanRooms');
  assert.ok(clean, 'the vacuum tile should offer cleanRooms');
  assert.equal(clean!.capability, 'vacuum_clean');
  assert.equal(clean!.id, 'eufy_vacuum_clean_rooms');
  assert.equal(clean!.autocomplete, 'vacuumRooms', 'the rooms are read off the robot, not the account');
  assert.deepEqual(ROOM_ARG_NAMES, ['room', 'room2', 'room3']);
  assert.equal(clean!.rawArg, 'room');
  assert.deepEqual(clean!.rawArgs, ROOM_ARG_NAMES, 'every slot reaches the run listener');
  assert.deepEqual(clean!.args.map((a) => a.name), ROOM_ARG_NAMES);
  for (const arg of clean!.args) assert.equal(arg.type, 'autocomplete');
  // One room is the least a clean can name; the other two may be left empty.
  assert.deepEqual(clean!.args.map((a) => a.required), [undefined, false, false]);
  for (const name of ROOM_ARG_NAMES) assert.ok(clean!.titleFormatted?.includes(`[[${name}]]`), `the sentence places ${name}`);
});

test('a single-entry pick carries no slot list', () => {
  const scene = offeredActions('vacuum').find((a) => a.method === 'startScene');
  assert.equal(scene!.rawArgs, undefined);
});

// ── doorbell quick responses ──

test('the doorbell tile offers a voice-response card backed by the doorbell\'s own list', () => {
  const play = offeredActions('doorbell').find((a) => a.method === 'playQuickResponse');
  assert.ok(play, 'the doorbell tile should offer playQuickResponse');
  assert.equal(play!.capability, 'doorbell');
  assert.equal(play!.id, 'eufy_doorbell_play_quick_response');
  // The SDK takes a bare voice id and publishes no argument for it, so the app renders the control
  // and passes the choice straight through.
  assert.equal(play!.rawArg, QUICK_RESPONSE_ARG_NAME, 'the voice id is a raw pass-through argument');
  assert.deepEqual(play!.args.map((a) => a.name), [QUICK_RESPONSE_ARG_NAME]);
  assert.equal(play!.args[0]!.type, 'autocomplete', 'the response is picked from the doorbell\'s own list');
  assert.equal(play!.autocomplete, 'quickResponses', 'the arg is filled from the doorbell, not the account');
  assert.ok(play!.titleFormatted?.includes(`[[${QUICK_RESPONSE_ARG_NAME}]]`), 'the sentence places the choice');
  assert.equal(offeredActions('camera').find((a) => a.method === 'playQuickResponse'), undefined);
});

test('the SDK still exposes the scene reader and the verb the card pairs it with', async () => {
  // The barrel-export guard again, and here it carries the whole card: the autocomplete is filled from
  // `scenes()` and the run listener calls `startScene`, both on the bound `vacuum_clean` object, so a
  // member missing from the SDK's table means a card that builds and then does nothing.
  const sdk = (await import('@mega-yfue/eufy-sdk')) as {
    CAPABILITY_MODULES?: Record<string, { members?: Record<string, unknown> }>;
    SCENE_TYPES?: readonly string[];
  };
  const members = sdk.CAPABILITY_MODULES?.vacuum_clean?.members ?? {};
  assert.ok('scenes' in members, 'vacuum_clean must publish the scenes reader');
  assert.ok('startScene' in members, 'vacuum_clean must publish startScene');
  assert.ok('cleanRooms' in members, 'vacuum_clean must publish cleanRooms');
  // The built-in scenes carry no name and are labelled off `type`, so the app's label table is only
  // correct while these are the vendor's four.
  assert.deepEqual([...(sdk.SCENE_TYPES ?? [])], ['custom', 'wholeHouseDaily', 'wholeHouseDeep', 'afterDinner', 'petArea']);
});

test('the SDK still exposes the light-effect catalog the autocomplete is filled from', async () => {
  // The barrel-export guard, stated as a test: `reportedRtspUrl` once compiled here but was missing
  // from the SDK barrel and broke the build on the user's machine. The autocomplete depends on both
  // `listLightEffects` and the client's raw `api`, so pin them here.
  const sdk = (await import('@mega-yfue/eufy-sdk')) as { listLightEffects?: unknown };
  assert.equal(typeof sdk.listLightEffects, 'function', 'listLightEffects must be a barrel export');
  assert.ok('api' in EufyMega.prototype, 'the client exposes the raw HTTP api the catalog fetch uses');
});

test('setEffect is a verified SDK method member, and setColor is left to the colour listener', () => {
  // setEffect is offered as a card; setColor is a method too but is wired via light_hue/light_saturation
  // (the colour listener), not a Flow card, so it must not appear here.
  assert.ok(methodsIn('smart_light').includes('setEffect'), 'setEffect is an SDK method');
  const offered = offeredActions('light').map((a) => a.method);
  assert.ok(offered.includes('setEffect'));
  assert.ok(!offered.includes('setColor'), 'setColor has no card — it rides the colour listener');
});

test('every tile-hidden setting is reachable as a Flow card from some tile', () => {
  // The guarantee behind hiding the control: nothing loses its only surface. Each hidden setting must
  // still appear as a toggle or value card on at least one tile whose devices can carry it.
  const reachable = new Set(
    TILES.flatMap((tile) =>
      [...toggleCapabilitiesForTile(tile), ...valueCapabilitiesForTile(tile)].map((t) => `${t.capability}.${t.property}`),
    ),
  );
  for (const key of TILE_HIDDEN) assert.ok(reachable.has(key), `${key} is hidden but has no Flow card anywhere`);
});

// ── value cards (a control that is not a switch) ──

test('the robot gets a suction card naming the vendor levels, not a raw wire number', () => {
  const suction = valueCapabilitiesForTile('vacuum').find((v) => v.capabilityId === 'eufy_suction_suction');
  assert.ok(suction, 'the vacuum tile offers a suction card');
  assert.equal(suction.type, 'enum');
  assert.deepEqual(
    suction.values?.map((v) => v.label),
    ['Quiet', 'Standard', 'Turbo', 'Max', 'BoostIQ', 'MaxPro'],
  );
  // The option id is the value the capability holds, which is the number the SDK writes.
  assert.deepEqual(suction.values?.map((v) => v.id), ['0', '1', '2', '3', '4', '5']);
  assert.equal(suction.actionId, 'eufy_vacuum_suction_suction_set_value');
  assert.equal(suction.conditionId, 'eufy_vacuum_suction_suction_equals');
  assert.equal(suction.triggerId, 'eufy_vacuum_suction_suction_became');
});

test('every suction card is filled by the robot, so none offers a level it does not have', () => {
  // An X10 Omni's own menu is four levels; the scale names six. A dropdown is baked into the manifest
  // and is the same for every robot in the tile, so the set, condition and trigger cards all take an
  // autocomplete the device fills in (see lib/value-domain) — the same levels its picker carries.
  const suction = valueCapabilitiesForTile('vacuum').find((v) => v.capabilityId === 'eufy_suction_suction');
  assert.equal(suction?.deviceValues, 'supportedLevels', 'the bound field naming what this robot accepts');

  const cards = JSON.parse(readFileSync('drivers/vacuum/driver.flow.compose.json', 'utf8')) as {
    triggers: Card[];
    conditions: Card[];
    actions: Card[];
  };
  const arg = (cards: Card[], id: string) => cards.find((c) => c.id === id)?.args?.find((a) => a.name === 'value');

  for (const [cards_, id] of [
    [cards.actions, suction!.actionId!],
    [cards.conditions, suction!.conditionId!],
    [cards.triggers, suction!.triggerId!],
  ] as const) {
    assert.equal(arg(cards_, id)?.type, 'autocomplete', `${id} is not filled by the robot`);
    assert.equal(arg(cards_, id)?.values, undefined, `${id} still bakes in options`);
  }
});

test('a condition and a trigger compare the id of the row an autocomplete hands back', () => {
  // An autocomplete argument arrives as `{ id, name }`, a Flow built on the old dropdown as the bare id;
  // comparing either as text against the level would never match, so both listeners unwrap it.
  const driver = readFileSync('lib/driver-base.ts', 'utf8');
  assert.match(driver, /const wanted = chosenValue\(/);
  assert.match(driver, /String\(chosenValue\(args\[VALUE_ARG\]\) \?\? ''\) === String\(state\[VALUE_ARG\]/);
});

/** As much of a generated Flow card as a test that reads the compose file asks about. */
interface Card {
  id: string;
  args?: { name: string; type: string; values?: { id: string }[] }[];
}

test('only a value whose accepted set is a per-device fact takes an autocomplete', () => {
  // The narrowing is stated once, in `DEVICE_DOMAINS`, and every other value card keeps the dropdown
  // its domain earns — a card whose options are the same on every device has no reason to be filled in
  // at runtime, and an autocomplete is a worse control than a dropdown when the list is fixed.
  for (const tile of TILES) {
    for (const value of valueCapabilitiesForTile(tile)) {
      if (!value.deviceValues) continue;
      assert.ok(DEVICE_DOMAINS[`${value.capability}.${value.property}`], `${value.capabilityId} is declared`);
      assert.ok(value.values?.length, `${value.capabilityId} has a domain to narrow`);
    }
  }
});

test('a state with a decoded domain gets a condition and a trigger, and no set card', () => {
  // A robot's activity is reported, never written: the way to change it is `vacuumcleaner_state`,
  // which Homey owns. So it is offered as something a Flow can WAIT for and TEST, not set.
  const activity = valueCapabilitiesForTile('vacuum').find((v) => v.capabilityId === 'eufy_vacuum_clean_activity');
  assert.ok(activity, 'the vacuum tile offers an activity card');
  assert.equal(activity.actionId, undefined, 'the activity is not settable');
  assert.ok(activity.conditionId && activity.triggerId);
  assert.ok(activity.values?.some((v) => v.id === 'cleaning'), 'the decoded states are the domain');
});

test('a camera-only battery setting reaches no card on a robot, on either half of the surface', () => {
  const vacuum = [
    ...toggleCapabilitiesForTile('vacuum').map((t) => t.capabilityId),
    ...valueCapabilitiesForTile('vacuum').map((v) => v.capabilityId),
  ];
  assert.ok(!vacuum.includes('eufy_battery_recordautostop'), 'a robot has no recording to auto-stop');
  assert.ok(!vacuum.includes('eufy_battery_powersource'), 'the solar panel is a camera accessory');
  // And they are still there for the devices they belong to.
  const camera = [
    ...toggleCapabilitiesForTile('camera').map((t) => t.capabilityId),
    ...valueCapabilitiesForTile('camera').map((v) => v.capabilityId),
  ];
  assert.ok(camera.includes('eufy_battery_recordautostop'));
  assert.ok(camera.includes('eufy_battery_powersource'));
});

test('the broken locating toggle is gone, and the find-robot card it duplicated is not', () => {
  // "Turn Locating on or off" sat beside "Find the robot" — the same DP — and could never run: its
  // write is the `locate()` method, which `setProperty` cannot resolve by name.
  const ids = toggleCapabilitiesForTile('vacuum').map((t) => t.capabilityId);
  assert.ok(!ids.includes('eufy_locate_locating'), 'a control with no reachable write is not offered');
  assert.ok(offeredActions('vacuum').some((a) => a.method === 'locate'), 'the beep is still a card');
});

test('a value card is offered only where the capability itself is', () => {
  for (const tile of TILES) {
    for (const value of valueCapabilitiesForTile(tile)) {
      assert.ok(!TILE_HIDDEN.has(`${value.capability}.${value.property}`) || value.capabilityId, tile);
      // Nothing withheld, nothing standard-only, nothing looked up from a runtime catalog.
      assert.ok(!WITHHELD.has(`${value.capability}.${value.property}`), `${value.capabilityId} is withheld`);
      assert.ok(!LOOKUPS[`${value.capability}.${value.property}`], `${value.capabilityId} is a catalog name`);
    }
  }
});

test('value card ids are tile-namespaced, valid, and collide with nothing else in the tile', () => {
  for (const tile of TILES) {
    const values = valueCapabilitiesForTile(tile);
    const ids = values.flatMap((v) => [v.actionId, v.conditionId, v.triggerId].filter(Boolean));
    for (const id of ids) {
      assert.match(id, /^[a-z0-9_]+$/, `${id} is not a safe id`);
      assert.ok(id.startsWith(`eufy_${tile}_`), `${id} is not namespaced to ${tile}`);
    }
    const taken = new Set([
      ...allEvents.map((e) => triggerIdFor(tile, e)),
      anyDetectionIdFor(tile),
      ...offeredActions(tile).map((a) => a.id),
      ...clientActionsFor(tile).map((a) => a.id),
      ...toggleCapabilitiesForTile(tile).flatMap((t) => [t.actionId, t.conditionId]),
    ]);
    for (const id of ids) assert.ok(!taken.has(id), `${id} collides with another card`);
    assert.equal(new Set(ids).size, ids.length, `collision within ${tile}`);
  }
});

test('the runtime finds a value card by capability, and finds nothing for one without', () => {
  // The guard the device fires a "became" trigger behind — the same table the generator wrote from.
  assert.equal(valueCardFor('vacuum', 'eufy_suction_suction')?.triggerId, 'eufy_vacuum_suction_suction_became');
  assert.equal(valueCardFor('vacuum', 'measure_battery'), undefined, 'a standard capability has no card here');
  assert.equal(valueCardFor('camera', 'eufy_suction_suction'), undefined, 'nor one from another tile');
});

test('every generated value trigger is one this tile declares', () => {
  for (const tile of TILES) {
    const file = `drivers/${tile}/driver.flow.compose.json`;
    if (!existsSync(file)) continue;
    const triggers = (JSON.parse(readFileSync(file, 'utf8')) as { triggers?: { id: string; args?: unknown[] }[] })
      .triggers ?? [];
    const expected = new Set(valueCapabilitiesForTile(tile).flatMap((v) => v.triggerId ?? []));
    for (const id of expected) {
      const card = triggers.find((t) => t.id === id);
      assert.ok(card, `${id} is missing from ${tile} — run \`npm run gen:flow\``);
      // A trigger that takes an argument needs one to compare against; the driver registers the listener.
      assert.equal(card.args?.length, 1, `${id} should carry the value it fired with`);
    }
  }
});

test('a numeric reading gets a threshold condition, and no trigger', () => {
  // The gap this closes: cards were built from `properties` alone and only for values with a named
  // domain, so every raw reading in the app — a robot's error code, its consumable hours, a cleaned
  // area — was a tile row no Flow could ask about. Two separate omissions, one symptom.
  const vacuum = valueCapabilitiesForTile('vacuum');
  const hours = vacuum.find((v) => v.capabilityId === 'eufy_vacuum_clean_filterhours');
  assert.ok(hours, 'a borrowed reading is still absent from the value cards');
  assert.equal(hours.type, 'number');
  assert.ok(hours.conditionId, 'a number has nothing to ask about');
  assert.equal(hours.triggerId, undefined, 'a reading moving by one unit is not an event');

  const errorCode = vacuum.find((v) => v.capabilityId === 'eufy_vacuum_clean_errorcode');
  assert.ok(errorCode?.conditionId, 'the error code cannot be tested in a Flow');
});

test('a named domain keeps equality, not a threshold', () => {
  // The two questions must not be confused: "activity is docked" is a match, and asking whether it is
  // "above docked" would be nonsense that still rendered.
  const activity = valueCapabilitiesForTile('vacuum').find((v) => v.capabilityId === 'eufy_vacuum_clean_activity');
  assert.ok(activity?.values?.length);
  assert.ok(activity.triggerId, 'a state change IS an event');
  const card = (JSON.parse(readFileSync('drivers/vacuum/driver.flow.compose.json', 'utf8')) as {
    conditions: { id: string; title: { en: string } }[];
  }).conditions.find((c) => c.id === activity.conditionId);
  assert.match(card.title.en, /!\{\{is\|is not\}\}/);
});

/**
 * Every custom capability a tile can install, as the two generators between them produce ids.
 *
 * Both `tools/gen-capabilities.ts` and `lib/flow.ts` walk `ownedProperties` plus `borrowedProperties`; this
 * repeats that walk so the spec below compares the same population both of them see.
 *
 * INSTALLS, which is why `isUnexposed` is skipped here as it is in `lib/flow.ts`. An unexposed member is
 * a param the SDK names and installs no getter for, so `describe()` never reports it and no device ever
 * carries the capability — there is nothing on a tile to ask about. The capability generator still emits
 * a definition for one (four such ids have shipped, and a shipped id is never deleted); that file being
 * inert is exactly why it is not this test's business.
 */
function installableIds(tile) {
  const out = [];
  for (const capability of TILE_CAPABILITIES[tile]) {
    for (const spec of [...ownedProperties(capability), ...borrowedProperties(capability)]) {
      if (isWithheld(capability, spec.name) || !isOfferedOnTile(tile, capability, spec.name)) continue;
      if (isUnexposed(capability, spec.name)) continue;
      // A standard Homey capability brings its own translated cards; a looked-up value is a name from
      // a runtime catalog with nothing to compare against. Neither is this generator's to card.
      const std = STANDARD[`${capability}.${spec.name}`];
      if (std && !std.alsoCustom) continue;
      if (LOOKUPS[`${capability}.${spec.name}`]) continue;
      // An instant is shown as a local time, a string with nothing to compare against.
      if (spec.kind === 'timestamp') continue;
      out.push({ id: customIdFor(capability, spec.name), type: spec.type });
    }
  }
  return out;
}

test('a param the SDK installs no getter for gets no Flow card', () => {
  // `unexposed` members are in the flat `properties` schema and out of the typed surface: the SDK names
  // the param and will not name its value space, so there is no getter and `describe()` never reports one.
  // Both card generators read `properties`, so without the gate each unexposed member became a condition
  // card — "Motion Sensitivity is above [[value]]" on every camera and doorbell — asking about a
  // capability no device ever installs, which `valueIs` can only answer by throwing.
  //
  // Pinned by ID rather than by walking the modules, so an SDK that starts exposing one of these fails
  // here and gets looked at, instead of quietly gaining six cards.
  const dead = [
    'eufy_motion_motionsensitivity',
    'eufy_motion_solosensitivity',
    'eufy_motion_indoorsensitivity',
    'eufy_motion_pirsensitivityraw',
    'eufy_motion_sensorpirsensitivity',
    'eufy_battery_batterypowerstats',
    'eufy_battery_camerainfo',
    'eufy_smart_light_lighteffectmode',
    'eufy_keypad_batterylow',
    'eufy_keypad_charging',
    'eufy_display_softwareversion',
  ];
  for (const tile of TILES) {
    const carded = [
      ...toggleCapabilitiesForTile(tile).map((t) => t.capabilityId),
      ...valueCapabilitiesForTile(tile).map((v) => v.capabilityId),
    ];
    for (const id of dead) assert.ok(!carded.includes(id), `${tile} offers a card for ${id}`);
  }
  // And the gate is the SDK's own mark, so every id above is still one. A member the SDK promotes drops
  // out of this list and earns its cards in the same edit.
  for (const [capability, property] of [
    ['motion', 'motionSensitivity'],
    ['battery', 'batteryPowerStats'],
    ['smart_light', 'lightEffectMode'],
    ['display', 'softwareVersion'],
  ] as const) {
    assert.ok(isUnexposed(capability, property), `${capability}.${property} is exposed now`);
  }
  // A member that IS exposed must not be caught by it, or the gate would be hiding live reads.
  assert.equal(isUnexposed('arming', 'armingMode'), false);
  assert.equal(isUnexposed('battery', 'batteryLevel'), false);
});

test('every capability a tile installs can be asked about in a Flow, except a bare string', () => {
  // The regression this exists for, found twice in one sitting and both times only from a user
  // noticing: a capability rendered on the tile that no Flow card could reach. First numbers and
  // borrowed reads on the value side, then read-only booleans on the toggle side — two different
  // omissions, one symptom, and nothing in the build said a word.
  //
  // A bare STRING with no domain is the one shape deliberately left out. There is no useful question
  // to ask of it: a firmware version, a time window's "22:00", a packed config blob. Equality against
  // any of those is a card that looks usable and never matches.
  const exempt = new Set();
  for (const tile of TILES) {
    const carded = new Set([
      ...toggleCapabilitiesForTile(tile).map((t) => t.capabilityId),
      ...valueCapabilitiesForTile(tile).map((v) => v.capabilityId),
    ]);
    for (const { id, type } of installableIds(tile)) {
      if (carded.has(id)) continue;
      assert.equal(type, 'string', `${tile}: ${id} is a ${type} with no Flow card`);
      exempt.add(id);
    }
  }
  // Pinned so the exemption cannot quietly grow into a hiding place for the next gap.
  assert.deepEqual([...exempt].sort(), ['eufy_contact_dailychecktimes', 'eufy_doorbell_notificationmode']);
});

test('a snooze duration is a number a Flow can set, though the device stores the whole snooze config', () => {
  // `motion.snoozeTime` is stored as the config blob the device reports and read as its duration. The
  // card follows the getter: a number to set, and a threshold to compare against.
  for (const tile of ['camera', 'doorbell'] as const) {
    const snooze = valueCapabilitiesForTile(tile).find((v) => v.capabilityId === 'eufy_motion_snoozetime');
    assert.ok(snooze, `${tile}: snooze has no value card`);
    assert.equal(snooze.type, 'number');
    assert.equal(snooze.actionId, `eufy_${tile}_motion_snoozetime_set_value`);
    assert.ok(snooze.conditionId);
    // The cards take seconds, as saved Flows hold them, while the capability holds minutes.
    assert.equal(snooze.per, 60);
  }
  const definition = JSON.parse(readFileSync('.homeycompose/capabilities/eufy_motion_snoozetime.json', 'utf8'));
  assert.equal(definition.type, 'number');
  assert.equal(definition.setable, true);
  assert.deepEqual([definition.units.en, definition.max, definition.step], ['min', 720, 15]);
});

test('a boolean the device only reports gets a condition and no action', () => {
  // `childLock` is read-only on every robot the SDK models. A Flow can ask about it; offering a card
  // that sets it would be a control that can only fail.
  const toggles = toggleCapabilitiesForTile('vacuum');
  const childLock = toggles.find((t) => t.capabilityId === 'eufy_vacuum_clean_childlock');
  assert.ok(childLock, 'a read-only boolean is still absent from the toggle cards');
  assert.ok(childLock.conditionId);
  assert.equal(childLock.actionId, undefined);

  // And a writable one keeps both.
  const power = toggles.find((t) => t.capabilityId === 'eufy_vacuum_clean_power');
  assert.ok(power?.actionId && power?.conditionId);
});

test('no action card is generated for a boolean that cannot be written', () => {
  const actions = (JSON.parse(readFileSync('drivers/vacuum/driver.flow.compose.json', 'utf8'))).actions ?? [];
  const ids = actions.map((a) => a.id);
  assert.ok(!ids.includes('eufy_vacuum_vacuum_clean_childlock_set'), 'a read-only boolean got a set card');
  assert.ok(ids.includes('eufy_vacuum_vacuum_clean_power_set'), 'a writable boolean lost its set card');
});

test('every detection trigger card is narrowed to the devices that carry that detection', () => {
  // A tile declares one card per detection its capabilities CAN emit, and its devices do not all emit
  // all of them — an entry sensor shares the sensor tile with a motion sensor. Without the filter the
  // entry sensor is offered "A vehicle was detected".
  for (const tile of TILES) {
    const file = `drivers/${tile}/driver.flow.compose.json`;
    if (!existsSync(file)) continue;
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as {
      triggers?: { id: string; $filter?: string }[];
    };
    for (const event of cardEventsForTile(tile)) {
      const want = detectionCardFilter(event);
      if (!want) continue;
      const card = (parsed.triggers ?? []).find((c) => c.id === triggerIdFor(tile, event));
      assert.ok(card, `${tile} declares no card for ${event}`);
      assert.equal(card.$filter, want, `${triggerIdFor(tile, event)} is not narrowed to its detection`);
    }
  }
});

test('a detection card is narrowed to a capability a device of its tile can actually carry', () => {
  // The other half of the filter's contract, and the half that broke. A marker no device can be
  // given is not a narrowing, it is a card declared in the manifest that reaches nobody — which is
  // exactly what happened to "A person was detected" once `person_detection` stopped describing
  // itself.
  //
  // The manifest here is the MAXIMAL device of each tile, assembled the way `describe()` assembles a
  // real one: a descriptor per capability the tile can hold, minus the ones that bind nothing. A
  // module with no members and no actions is bound to no object, and `describeBound` walks the bound
  // objects — so those capabilities are named in `describe().capabilities` and appear in no
  // descriptor at all. Leave them out here and this asks the question the Flow picker asks.
  const binds = (capability: string) => {
    const m = (CAPABILITY_MODULES as Record<string, { members?: unknown; actions?: unknown }>)[capability];
    return Boolean(m?.members) || Boolean(m?.actions);
  };
  for (const tile of TILES) {
    const caps = TILE_CAPABILITIES[tile];
    const installed = new Set(
      capabilitiesFor(
        {
          capabilities: caps,
          details: caps
            .filter(binds)
            .map((capability) => ({ capability, reads: [], actions: [], events: eventsOf(capability) })),
        } as never,
        tile,
      ).capabilities,
    );
    for (const event of cardEventsForTile(tile)) {
      const filter = detectionCardFilter(event);
      if (!filter) continue;
      const marker = filter.replace('capabilities=', '');
      assert.ok(installed.has(marker), `${triggerIdFor(tile, event)} is filtered on ${marker}, which no ${tile} gets`);
    }
  }
});

test('the generic card is narrowed by a capability every detecting device in its tile has', () => {
  // ANY_DETECTION_FILTER names `alarm_motion` because the catch-all stands for every detection rather
  // than one of them. That is only safe while a tile cannot declare the generic card without also
  // declaring the `motion` card that installs `alarm_motion` — which is what this proves.
  assert.equal(ANY_DETECTION_FILTER, 'capabilities=alarm_motion');
  for (const tile of TILES) {
    if (!hasAnyDetectionCard(tile)) continue;
    assert.ok(
      cardEventsForTile(tile).includes('motion'),
      `${tile} offers the generic detection card but nothing there installs alarm_motion`,
    );
  }
});

test('the known-person card rides the person event and is offered where person detection is', () => {
  // `personDetected` is two things the wire keeps apart: an IDENTITY_PERSON_DETECTION that names an
  // enrolled face, and a bare FACE_DETECTION that says only that somebody is there. The SDK's one
  // semantic name cannot express the difference, so the card this app fires itself does.
  const triggers = CLIENT_TRIGGERS.filter((t) => t.kind === 'knownPerson');
  assert.deepEqual(triggers.flatMap((t) => t.tiles).sort(), ['camera', 'doorbell']);
  for (const trigger of triggers) {
    assert.equal(trigger.event, 'personDetected', 'a client trigger must ride a real SDK event');
    const tile = trigger.tiles[0]!;
    assert.ok(cardEventsForTile(tile).includes(trigger.event), `${tile} declares no card for ${trigger.event}`);
    // The same narrowing its own event's card carries, so the two appear on exactly the same devices.
    assert.equal(trigger.filter, detectionCardFilter('personDetected'));
  }
  // And it only fires on that event: asking for any other one answers nothing.
  assert.deepEqual(clientTriggersFor('camera', 'motion'), []);
  assert.deepEqual(clientTriggersFor('camera', 'strangerDetected'), []);
  assert.equal(clientTriggersFor('camera', 'personDetected').length, 1);
  // A tile with no person detection offers none at all.
  assert.deepEqual(clientTriggersFor('sensor'), []);
});

test('the alarm turned on card fires only when the alarm is triggered', () => {
  assert.equal(eventCardFires('alarm', { phase: 'triggered' }), true);
  assert.equal(eventCardFires('alarm', { phase: 'delayed' }), false);
  assert.equal(eventCardFires('alarm', { phase: 'stopped' }), false);
  assert.equal(eventCardFires('alarm', {}), false);
  assert.equal(eventCardFires('motion', undefined), true);
});

test('a lock event is a bolt that moved or a warning, never both', () => {
  assert.equal(eventCardFires('lockState', { eventType: LockPushEvent.APP_LOCK, locked: true }), true);
  assert.equal(eventCardFires('lockState', { eventType: LockPushEvent.LOW_POWER }), false);
  assert.equal(lockWarningOf({ eventType: LockPushEvent.APP_LOCK, locked: true }), undefined);
  const words = JSON.parse(readFileSync('locales/en.json', 'utf8')).lock_warning as Record<string, string>;
  const keys = [];
  for (let type: number = LockPushEvent.LOW_POWER; type <= LockPushEvent.DOOR_STATE_ERROR; type++) keys.push(lockWarningOf({ eventType: type }));
  assert.deepEqual(keys, Object.keys(words), 'a warning without words, or words without a warning');
});

test('a camera that is also a lock has the lock triggers, offered on no other camera', () => {
  for (const tile of ['camera', 'doorbell'] as const) {
    const lock = clientTriggersFor(tile, 'lockState');
    assert.deepEqual(lock.map((t) => t.kind), ['lockMoved', 'lockWarning']);
    for (const trigger of lock) assert.equal(trigger.filter, 'capabilities=locked');
  }
  assert.deepEqual(clientTriggersFor('lock', 'lockState').map((t) => [t.kind, t.filter]), [['lockWarning', undefined]]);
});

test('the battery is low card fires only for a low battery, not a hot or a full one', () => {
  assert.equal(eventCardFires('batteryAlert', { state: 'low' }), true);
  assert.equal(eventCardFires('batteryAlert', { state: 'full' }), false);
  assert.equal(eventCardFires('batteryAlert', { state: 'hot' }), false);
});

test('the alarm is three cards: its own for the start, client cards for the countdown and the stop', () => {
  // One `alarm` event carries the whole lifecycle in its `phase`; the countdown and the stop are cards of their own.
  assert.equal(EVENT_TITLES['alarm'], 'The alarm turned on');
  const triggers = CLIENT_TRIGGERS.filter((t) => t.event === 'alarm');
  assert.deepEqual(triggers.map((t) => t.id), ['eufy_station_alarm_off', 'eufy_station_alarm_countdown']);
  for (const trigger of triggers) assert.deepEqual(trigger.tiles, ['station']);
  assert.ok(cardEventsForTile('station').includes('alarm'), 'station declares no card for alarm');
  assert.deepEqual(clientTriggersFor('station', 'armingModeChanged'), []);
});

test('a client trigger is in the generated cards, and names the token the device fills', () => {
  // PERSON_TOKEN is the one name both halves use — the card declares it here, `tokensFor` fills it
  // in device-base. A token a card did not declare is at best ignored and at worst a rejected
  // trigger, so the two agreeing is the whole contract.
  for (const trigger of CLIENT_TRIGGERS) {
    const tile = trigger.tiles[0]!;
    const parsed = JSON.parse(readFileSync(`drivers/${tile}/driver.flow.compose.json`, 'utf8')) as {
      triggers: { id: string; $filter?: string; tokens?: { name: string }[] }[];
    };
    const card = parsed.triggers.find((c) => c.id === trigger.id);
    assert.ok(card, `${tile} declares no card for ${trigger.id} — run \`npm run gen:flow\``);
    assert.equal(card.$filter, trigger.filter);
    assert.deepEqual(card.tokens?.map((t) => t.name), trigger.tokens?.map((t) => t.name));
    if (trigger.kind === 'lockWarning') continue; // Fills its own token, which the (un)locked card has no use for.
    // The event's own card carries the same tokens, because the client card is that event narrowed.
    const own = parsed.triggers.find((c) => c.id === triggerIdFor(tile, trigger.event));
    assert.deepEqual(own?.tokens?.map((t) => t.name), trigger.tokens?.map((t) => t.name));
  }
});

test('no client trigger collides with an event card', () => {
  // `triggerIdFor` builds both, so a client trigger named after a future SDK event would silently
  // take that event's card over.
  for (const tile of TILES) {
    const events = new Set(cardEvents.map((e) => triggerIdFor(tile, e)));
    for (const trigger of clientTriggersFor(tile)) {
      assert.ok(!events.has(trigger.id), `${trigger.id} collides with an SDK event's card`);
      assert.notEqual(trigger.id, anyDetectionIdFor(tile));
    }
  }
});

test('a card with no capability behind it is left unfiltered', () => {
  // Every non-detection trigger stays offered on every device in the tile; a doorbell press is
  // narrowed like any other detection, to the doorbells carrying its sensor.
  const doorbell = JSON.parse(readFileSync('drivers/doorbell/driver.flow.compose.json', 'utf8')) as {
    triggers: { id: string; $filter?: string }[];
  };
  const press = doorbell.triggers.find((c) => c.id === triggerIdFor('doorbell', 'doorbellPress'));
  assert.equal(press?.$filter, 'capabilities=eufy_detect_ring');
  const battery = doorbell.triggers.find((c) => c.id === triggerIdFor('doorbell', 'batteryAlert'));
  assert.equal(battery?.$filter, undefined);
});

test('a value became card fires on a device-confirmed change, including one made from Homey', () => {
  // Set from Homey: the capability already holds the new value; the device's last report did not.
  assert.equal(valueEntered('away', 'home', 'home'), true);
  // Changed on the device or in the vendor app: capability and last report both hold the old value.
  assert.equal(valueEntered('away', 'away', 'home'), true);
  // A refresh repeating the last report is not a change, whatever the capability holds.
  assert.equal(valueEntered('home', 'home', 'home'), false);
  assert.equal(valueEntered('home', 'away', 'home'), false);
  // First report after a restart: the persisted value is the baseline.
  assert.equal(valueEntered(undefined, 'away', 'home'), true);
  assert.equal(valueEntered(undefined, 'home', 'home'), false);
  // A capability filling in for the first time is not a change.
  assert.equal(valueEntered(undefined, null, 'home'), false);
  assert.equal(valueEntered(undefined, undefined, 'home'), false);
});
