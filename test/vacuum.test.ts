import { test } from 'vitest';
import assert from 'node:assert/strict';
import { CAPABILITY_MODULES } from '@mega-yfue/eufy-sdk';
import {
  COMMAND_CAPABILITIES, STANDARD, VACUUM_STATE_COMMANDS, actionArguments, alarmNext, alarmTypes, capabilitiesFor, commandBindingFor,
  resolveAction, resolveRead, stopAlarmTypes, type Detail,
} from '../lib/capability-map.js';


/** The capability set a vacuum reporting everything its modules can would receive. */
function vacuumCapabilities(): string[] {
  const details: Detail[] = ['vacuum_clean', 'vacuum_dock', 'suction', 'locate'].map((cap) => ({
    capability: cap,
    reads: (CAPABILITY_MODULES[cap as never]?.properties ?? []).map((p) => ({
      property: p.name,
      type: p.type,
      writable: Boolean(p.writable),
    })),
  }));
  return capabilitiesFor({ details }).capabilities;
}

const activity = (v: string) =>
  resolveRead('vacuum_clean', { property: 'activity', type: 'string', writable: false })?.read?.(v as never);

test('a vacuum gets Homey’s own vacuum capability, not a bespoke one', () => {
  const caps = vacuumCapabilities();
  for (const id of ['vacuumcleaner_state', 'measure_battery']) {
    assert.ok(caps.includes(id), `missing ${id}`);
  }
  // `power` is deliberately not `onoff`: beside the state picker it would read as start/stop, which
  // the SDK says it is not. It stays available, named for what it does.
  assert.ok(caps.includes('eufy_vacuum_clean_power'));
  assert.ok(!caps.includes('onoff'));
});

test('the states Homey can express are mapped', () => {
  assert.equal(activity('cleaning'), 'cleaning');
  assert.equal(activity('docked'), 'docked');
  assert.equal(activity('idle'), 'stopped');
  assert.equal(activity('paused'), 'stopped');
});

test('a robot driving home is not reported as cleaning or docked', () => {
  // Homey has no "returning". Calling it either would fire the wrong Flow, so it is left unmapped
  // and the capability keeps its previous value while the precise activity sensor shows the truth.
  assert.equal(activity('returning'), undefined);
});

test('states that are not run states are left unmapped', () => {
  assert.equal(activity('error'), undefined);
  assert.equal(activity('unknown'), undefined);
});

test('every mapped value is one Homey actually accepts', async () => {
  const { Device } = await import('homey-lib');
  const allowed = new Set(
    (Device.getCapabilities().vacuumcleaner_state.values as { id: string }[]).map((v) => v.id),
  );
  for (const raw of ['cleaning', 'docked', 'idle', 'paused']) {
    assert.ok(allowed.has(activity(raw) as string), `${raw} → ${String(activity(raw))} is not a Homey value`);
  }
});

test('every activity the SDK can report is either mapped or deliberately not', () => {
  // Guards against the SDK adding an activity that silently falls through.
  const known = ['idle', 'error', 'docked', 'cleaning', 'returning', 'paused', 'unknown'];
  const spec = CAPABILITY_MODULES.vacuum_clean.properties?.find((p) => p.name === 'activity');
  const declared = (spec?.decodedValues ?? known) as readonly string[];
  assert.deepEqual([...declared].sort(), [...known].sort(), 'the SDK activity domain changed');
});

test('the precise activity is installed beside the standard capability', () => {
  // vacuumcleaner_state cannot express "returning" or "error", so dropping the raw value would make
  // those states invisible.
  const caps = vacuumCapabilities();
  assert.ok(caps.includes('vacuumcleaner_state'));
  assert.ok(caps.includes('eufy_vacuum_clean_activity'));
});

test('guard mode no longer doubles up — one capability, nine modes', () => {
  // It was the second `alsoCustom` property: `homealarm_state` for the three modes Homey can express and
  // the generated picker for all nine. Now that every mode is settable the standard one added a duplicate
  // control and nothing else, so the mapping is gone. See lib/capability-map.ts.
  const details: Detail[] = [
    { capability: 'arming', reads: [{ property: 'armingMode', type: 'enum', writable: true }] },
  ];
  const caps = capabilitiesFor({ details }).capabilities;
  assert.deepEqual(caps, ['eufy_arming_armingmode']);
});

test('only properties that need it are doubled up', () => {
  // Doubling every property would clutter every device; alsoCustom is for a wider domain only. Guard mode
  // was the other one and is not mapped at all now, which leaves the robot's activity as the single case:
  // `returning` and `error` have no Homey equivalent, and the standard capability brings the cards.
  const doubled = Object.entries(STANDARD).filter(([, e]) => e.alsoCustom).map(([k]) => k);
  assert.deepEqual(doubled.sort(), ['vacuum_clean.activity']);
});

test('suction is left as its own picker rather than forced into Homey’s job modes', () => {
  // eufy has Quiet/Standard/Turbo/Max/BoostIQ/MaxPro; Homey has off/normal/high/turbo/mop/auto. The
  // names do not correspond, so mapping them would misreport the setting.
  assert.equal(STANDARD['suction.suction'], undefined);
  assert.ok(vacuumCapabilities().includes('eufy_suction_suction'));
});

test('consumables and dock state come through as readings', () => {
  const caps = vacuumCapabilities();
  for (const id of ['eufy_vacuum_clean_sidebrushhours', 'eufy_vacuum_dock_dockstate', 'alarm_tank_empty']) {
    assert.ok(caps.includes(id), `missing ${id}`);
  }
});

test('no vacuum capability emits an event, so nothing arrives unprompted', () => {
  // The reason a vacuum needs a refresh loop rather than event-driven updates: the SDK's vacuum
  // modules declare no inbound events at all, so a device driven only by events is frozen at
  // whatever it had when it was first resolved.
  for (const cap of ['vacuum_clean', 'vacuum_dock', 'suction', 'locate'] as const) {
    const events = (CAPABILITY_MODULES[cap]?.events ?? []).map((e) => e.emit).filter(Boolean);
    assert.deepEqual(events, [], `${cap} now emits events — the refresh loop may be redundant for it`);
  }
});

test('leak and smoke are the same case on the sensor side', () => {
  for (const cap of ['leak', 'smoke'] as const) {
    const events = (CAPABILITY_MODULES[cap]?.events ?? []).map((e) => e.emit).filter(Boolean);
    assert.deepEqual(events, [], `${cap} now emits events`);
  }
});

// ── action cards ──

/** A manifest slice as `describe()` returns it for a robot that installed all four verbs. */
const aiotRobot = {
  details: [
    {
      capability: 'vacuum_clean',
      accessor: 'vacuumClean',
      actions: [
        { name: 'startCleaning', args: [] },
        { name: 'pauseCleaning', args: [] },
        { name: 'resumeCleaning', args: [] },
        { name: 'returnToDock', args: [] },
      ],
    },
  ],
};

test('start, pause, resume and dock resolve on a robot that installed them', () => {
  for (const method of ['startCleaning', 'pauseCleaning', 'resumeCleaning', 'returnToDock']) {
    assert.deepEqual(resolveAction(aiotRobot, 'vacuum_clean', method), { accessor: 'vacuumClean', args: [] }, method);
  }
});

test('an action the device did not install is refused rather than called', () => {
  // The legacy Tuya robot: the card exists for the whole tile, the method exists only on AIoT.
  const tuyaRobot = { details: [{ capability: 'vacuum_clean', accessor: 'vacuumClean', actions: [] }] };
  assert.equal(resolveAction(tuyaRobot, 'vacuum_clean', 'startCleaning'), null);
  // And a capability the device does not have at all.
  assert.equal(resolveAction(aiotRobot, 'locate', 'locate'), null);
});

test('an action that takes an argument resolves, and is positioned by name', () => {
  const takesOne = {
    details: [{ capability: 'siren', accessor: 'siren', actions: [{ name: 'trigger', args: [{ name: 'seconds' }] }] }],
  };
  const resolved = resolveAction(takesOne, 'siren', 'trigger')!;
  assert.deepEqual(resolved.args, [{ name: 'seconds' }]);
  assert.deepEqual(actionArguments(resolved.args, { seconds: 30 }), [30]);
});

test('"Stop the alarm" closes the types last sounded, else every type the device lists', () => {
  // A camera's `siren.stop()` with no types throws, so the card, which has no field, must supply them.
  const args = [{ name: 'types', optional: true, values: [0, 1, 2] }];
  assert.deepEqual(actionArguments(args, { types: stopAlarmTypes('2', args) }), [2]);
  assert.deepEqual(actionArguments(args, { types: stopAlarmTypes(undefined, args) }), [[0, 1, 2]]);
  // A sensor siren publishes no types and its stop takes none.
  assert.deepEqual(actionArguments([{ name: 'types', optional: true }], { types: stopAlarmTypes(undefined, []) }), []);
});

test('"Sound the alarm" picks a type the device takes when the card has none, and always on a HomeBase', () => {
  const listing = (...values: number[]) => [{ name: 'types', values }];
  assert.equal(alarmTypes('station', undefined, listing(0, 1, 2, 3)), 3, 'a migrated card');
  assert.equal(alarmTypes('station', '0', listing(0, 1, 2, 3)), 3, 'a card saved while it had the choice');
  assert.equal(alarmTypes('station', undefined, listing(0)), 0);
  assert.equal(alarmTypes('camera', undefined, listing(2)), 2);
  assert.equal(alarmTypes('camera', '1', listing(0, 1, 2)), '1');
});

test('a timed alarm is stopped early or sounded again, since the device only ever sounds 30 s', () => {
  assert.equal(alarmNext(undefined), undefined, 'a card saved without the field sounds the 30 s');
  assert.equal(alarmNext(30), undefined);
  assert.deepEqual(alarmNext('10'), { afterMs: 10_000, then: 'stop' });
  assert.deepEqual(alarmNext(75), { afterMs: 30_000, then: 'trigger', seconds: 45 });
  assert.deepEqual(alarmNext(45), { afterMs: 30_000, then: 'trigger', seconds: 15 });
  assert.deepEqual(alarmNext(60), { afterMs: 30_000, then: 'trigger', seconds: 30 });
  for (const bad of [0, -5, Number.NaN, 'x']) assert.equal(alarmNext(bad), undefined);
});

test('a required argument the card did not fill in refuses the call', () => {
  // Better a card that says it cannot run than one that sends a frame with a missing field.
  assert.equal(actionArguments([{ name: 'seconds' }], {}), null);
});

test('an optional argument may be omitted, leaving the SDK’s own default', () => {
  assert.deepEqual(actionArguments([{ name: 'on', optional: true }], {}), []);
  assert.deepEqual(actionArguments([{ name: 'on', optional: true }], { on: false }), [false]);
});

test('a dropdown over a numeric domain hands the number back, not its option id', () => {
  // Same boundary as the enum capabilities: Homey option ids are strings, the SDK wants the number.
  assert.deepEqual(actionArguments([{ name: 'mode', values: [0, 1, 63] }], { mode: '63' }), [63]);
  assert.deepEqual(actionArguments([{ name: 'tone', values: ['a', 'b'] }], { tone: 'b' }), ['b']);
});

test('an action whose arguments are undescribed is refused, not assumed nullary', () => {
  // `undefined` args mean "nobody has stated them", which is not the same promise as `[]`.
  const unstated = {
    details: [{ capability: 'vacuum_clean', accessor: 'vacuumClean', actions: [{ name: 'startCleaning' }] }],
  };
  assert.equal(resolveAction(unstated, 'vacuum_clean', 'startCleaning'), null);
});

test('an argument-taking verb still cannot back the state picker', () => {
  // The picker has no argument of its own, so `callableActions` stays strict where `resolveAction`
  // has widened: a `startCleaning(room)` must not become a picker value that calls it with nothing.
  const binding = stateBinding([{ name: 'startCleaning', args: [{ name: 'room' }] }]);
  assert.equal(binding?.writable, false);
});

// ── the vacuumcleaner_state picker ──

/** The four verbs a confirmed AIoT robot publishes, as `describe()` shapes them. */
const VERBS = ['startCleaning', 'pauseCleaning', 'resumeCleaning', 'returnToDock'].map((name) => ({
  name,
  args: [],
}));

/** The `vacuumcleaner_state` binding for a robot publishing `actions`, or none. */
function stateBinding(actions: { name: string; args?: readonly unknown[] }[]) {
  const detail: Detail = {
    capability: 'vacuum_clean',
    accessor: 'vacuumClean',
    reads: [{ property: 'activity', type: 'enum', writable: false }],
    actions,
  };
  return capabilitiesFor({ details: [detail] }).bindings.get('vacuumcleaner_state');
}

test('the state picker is writable on a robot that published the verbs', () => {
  const binding = stateBinding(VERBS);
  assert.ok(binding?.writable, 'vacuumcleaner_state should be writable');
  assert.ok(binding?.command, 'and its writes should be commands, not property writes');
});

test('the state picker is read-only where the SDK confirmed no verb', () => {
  // The legacy Tuya robot: the activity read lands, so the capability appears, but nothing can move
  // it. A picker that silently does nothing is the thing this keeps off the screen.
  const binding = stateBinding([]);
  assert.equal(binding?.writable, false);
  assert.equal(binding?.command, undefined);
});

test('the state picker writes through the verbs before the robot re-reports its activity', () => {
  // Homey keeps `vacuumcleaner_state` from the last run, and the robot's activity arrives only when it
  // next reports — the window where the tile and the built-in Dock/Stop cards hit no listener.
  assert.ok(COMMAND_CAPABILITIES.has('vacuumcleaner_state'));
  const binding = commandBindingFor({ details: [{ capability: 'vacuum_clean', actions: VERBS }] }, 'vacuumcleaner_state');
  assert.equal(binding?.capability, 'vacuum_clean');
  assert.equal(binding?.property, 'activity');
  assert.equal(binding?.command?.('docked', undefined), 'returnToDock');
  assert.equal(binding?.command?.('stopped', undefined), 'pauseCleaning');
});

test('and gives no route where the robot published no verb, or has not described itself', () => {
  assert.equal(commandBindingFor({ details: [{ capability: 'vacuum_clean', actions: [] }] }, 'vacuumcleaner_state'), undefined);
  assert.equal(commandBindingFor({ details: [] }, 'vacuumcleaner_state'), undefined);
});

test('each state the robot can be told to reach maps to its verb', () => {
  const command = stateBinding(VERBS)!.command!;
  assert.equal(command('cleaning', 'idle'), 'startCleaning');
  assert.equal(command('stopped', 'cleaning'), 'pauseCleaning');
  assert.equal(command('docked', 'cleaning'), 'returnToDock');
  // Driving home is how the robot charges; there is no separate "go and charge" verb.
  assert.equal(command('charging', 'cleaning'), 'returnToDock');
});

test('a paused robot told to clean carries on rather than starting again', () => {
  // `startCleaning` is a FRESH run per the SDK, so using it here would throw away the job in progress.
  assert.equal(stateBinding(VERBS)!.command!('cleaning', 'paused'), 'resumeCleaning');
});

test('and falls back to starting where resume was not published', () => {
  const partial = VERBS.filter((v) => v.name !== 'resumeCleaning');
  assert.equal(stateBinding(partial)!.command!('cleaning', 'paused'), 'startCleaning');
});

test('spot cleaning is refused rather than approximated', () => {
  // eufy has no confirmed spot-clean verb, and `startCleaning` would do the whole floor instead.
  assert.equal(stateBinding(VERBS)!.command!('spot_cleaning', 'idle'), undefined);
});

test('a verb the robot did not publish is never named, whatever the table says', () => {
  const onlyDock = stateBinding([{ name: 'returnToDock', args: [] }])!;
  assert.equal(onlyDock.command!('docked', 'cleaning'), 'returnToDock');
  assert.equal(onlyDock.command!('cleaning', 'idle'), undefined);
  assert.equal(onlyDock.command!('stopped', 'cleaning'), undefined);
});

test('every verb the command table can name is one the SDK still declares', () => {
  // The rename guard: a table pointing at a method that no longer exists would leave a dead picker.
  const declared = Object.entries(
    (CAPABILITY_MODULES.vacuum_clean as unknown as { members: Record<string, unknown> }).members,
  )
    .filter(([, m]) => typeof (m as { method?: unknown })?.method === 'function')
    .map(([name]) => name);
  for (const method of VACUUM_STATE_COMMANDS.methods) {
    assert.ok(declared.includes(method), `${method} is not an SDK method member`);
  }
});

test('every state VACUUM_ACTIVITY_TO_HOMEY reports is one the picker can also be set to', () => {
  // Otherwise the picker shows a value it refuses to accept back — a control that reads one way and
  // writes another. `spot_cleaning` is the deliberate exception: nothing ever reports it.
  const reported = ['cleaning', 'docked', 'stopped'];
  for (const state of reported) {
    assert.notEqual(VACUUM_STATE_COMMANDS.pick(state, 'idle').length, 0, `${state} cannot be set`);
  }
});
