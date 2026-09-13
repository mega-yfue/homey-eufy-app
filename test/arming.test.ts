import { test } from 'vitest';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { CAPABILITY_MODULES } from '@mega-yfue/eufy-sdk';
import { QUALIFY_MODE_ACTION_ID, QUALIFY_MODE_ARG, offeredActions, valueCapabilitiesForTile } from '../lib/flow.js';
import {
  STANDARD, capabilitiesFor, narrowsWrite, writeIsNarrowed, writeOnlyMembers, type Detail,
} from '../lib/capability-map.js';

/**
 * A HomeBase's guard mode as `describe()` reports it: nine modes readable, three writable.
 *
 * The SDK captured the write byte-exact for `away` (0), `home` (1) and `disarmed` (63) and refuses
 * the other six, which the vendor's app names but was never observed sending.
 */
const station: Detail = {
  capability: 'arming',
  accessor: 'arming',
  reads: [
    {
      accessor: 'mode',
      property: 'armingMode',
      type: 'enum',
      writable: true,
      values: [0, 1, 2, 3, 4, 5, 6, 47, 63],
    },
  ],
  actions: [{ name: 'setMode', reflects: 'mode', args: [{ values: [0, 1, 63] }] }],
};

const bindings = () => capabilitiesFor({ details: [station] }).bindings;

test('a station gets both the standard control and the generated readout', () => {
  const { capabilities } = capabilitiesFor({ details: [station] });
  assert.deepEqual(capabilities, ['homealarm_state', 'eufy_arming_armingmode']);
});

test('the generated picker fills in, because the SDK’s number is coerced to the option id', () => {
  // The bug this replaces: the SDK stores the enum as a NUMBER and a generated Homey enum declares
  // its option ids as STRINGS, so `setCapabilityValue(id, 0)` was rejected and the picker stayed
  // blank. The primary binding was fixed; the `alsoCustom` one beside it was not.
  const read = bindings().get('eufy_arming_armingmode')!.read!;
  assert.equal(read(0 as never), '0');
  assert.equal(read(63 as never), '63');
});

test('the generated picker is read-only, because six of its nine modes cannot be sent', () => {
  assert.equal(bindings().get('eufy_arming_armingmode')!.writable, false);
});

test('the standard capability still writes, and covers every mode the SDK will send', () => {
  const homealarm = bindings().get('homealarm_state')!;
  assert.ok(homealarm.writable);
  const settable = station.actions![0]!.args![0]!.values!;
  for (const [homey, wire] of [['armed', 0], ['partially_armed', 1], ['disarmed', 63]] as const) {
    assert.equal(homealarm.read!(wire as never), homey);
    assert.equal(homealarm.write!(homey as never), wire);
    assert.ok(settable.includes(wire), `${homey} is not in the SDK's settable set`);
  }
});

test('a setter that accepts everything its read reports leaves the capability writable', () => {
  const wide: Detail = {
    ...station,
    actions: [{ name: 'setMode', reflects: 'mode', args: [{ values: [0, 1, 2, 3, 4, 5, 6, 47, 63] }] }],
  };
  assert.equal(writeIsNarrowed(wide, wide.reads![0]!), false);
  assert.equal(capabilitiesFor({ details: [wide] }).bindings.get('eufy_arming_armingmode')!.writable, true);
});

test('the join is on accessor, not property — the two differ here', () => {
  // `reflects` names the member (`mode`); the read names the flat property (`armingMode`). Joining on
  // the wrong one silently finds no setter, which looks exactly like "the SDK published no narrowing".
  assert.equal(station.reads![0]!.accessor, 'mode');
  assert.equal(station.reads![0]!.property, 'armingMode');
  assert.ok(writeIsNarrowed(station, station.reads![0]!));
  assert.equal(writeIsNarrowed(station, { ...station.reads![0]!, accessor: 'armingMode' }), false);
});

test('narrowing needs both domains stated, and a real difference', () => {
  assert.equal(narrowsWrite([0, 1, 63], [0, 1, 63]), false);
  assert.equal(narrowsWrite([0, 1, 63], undefined), false, 'an unstated write domain is not a narrowing');
  assert.equal(narrowsWrite(undefined, [0, 1]), false);
  assert.equal(narrowsWrite([], [0]), false);
  assert.ok(narrowsWrite([0, 1, 63], [0, 63]));
});

test('the SDK accepts four guard modes, and all four are now settable', () => {
  // This test fired once and it was right to: the SDK widened `ArmingMode` from away/home/disarmed to
  // include CUSTOM1 (mode 3), and the app was dropping it. Pinned as the CURRENT set so the next widening
  // fails this again.
  const mode = (CAPABILITY_MODULES.arming as unknown as { members: Record<string, { args?: { values?: number[] }[] }> })
    .members.mode!;
  assert.deepEqual(mode.args?.[0]?.values, [0, 1, 3, 63]);
  // `homealarm_state` still maps three, and that is all it can: Homey has exactly three alarm states.
  const write = STANDARD['arming.armingMode']?.write;
  assert.deepEqual(
    ['armed', 'partially_armed', 'disarmed'].map((v) => write?.(v)),
    [0, 1, 63],
    'the three Homey alarm states still map to away/home/disarmed',
  );
  assert.equal(write?.('custom1'), undefined, 'custom1 has no Homey alarm state to be');
  // Which is why the fourth is reached through the guard-mode card instead — see the test below.
});

test('every settable guard mode is reachable, including the one Homey has no slot for', () => {
  // CUSTOM1 (mode 3) is the case this exists for. `homealarm_state` has three slots and all three are
  // taken, so a fourth settable mode has nowhere standard to go — and the generated picker cannot become
  // the answer either, because it lists all NINE readable modes and only four can be sent.
  //
  // So the SET action carries the narrower domain while the capability keeps the wider one. Every mode
  // the SDK accepts is settable from a Flow; every mode it reports is still readable on the tile.
  const card = valueCapabilitiesForTile('station').find((v) => v.capabilityId === 'eufy_arming_armingmode');
  assert.ok(card, 'a HomeBase should offer the guard-mode value card');
  assert.ok(card!.actionId, 'the guard mode should be settable from a Flow');
  assert.deepEqual(card!.setValues?.map((v) => v.id), ['0', '1', '3', '63'], 'exactly the writable modes');
  // Labelled from the READ's domain — a setter argument publishes bare numbers, and a dropdown of
  // "0"/"1"/"3"/"63" beside a picker that says "away"/"home" would be two names for one thing.
  assert.deepEqual(card!.setValues?.map((v) => v.label), ['away', 'home', 'custom1', 'disarmed']);
  // The condition and the trigger keep all nine, because they ask what the capability HOLDS.
  assert.equal(card!.values?.length, 9);
  assert.ok(card!.conditionId && card!.triggerId);
});

test('the qualification card offers exactly the modes the setter refuses', () => {
  // The instrument, not a control. `Set Arming Mode` offers the four whose write the SDK captured; this
  // offers the other five, so that between them the two cards name all nine and neither names a mode
  // twice. Both domains come off `ARMING_MODE_WIRE`, so promoting one of the five moves it from this card
  // to that one in a single SDK bump — which is what this pair of assertions is holding.
  const card = offeredActions('station').find((a) => a.id === QUALIFY_MODE_ACTION_ID);
  assert.ok(card, 'a HomeBase should offer the guard-mode qualification card');
  assert.equal(card!.capability, 'arming');
  assert.equal(card!.method, 'qualifyMode');

  const arg = card!.args.find((a) => a.name === QUALIFY_MODE_ARG);
  assert.ok(arg, 'the card takes the mode as its one argument');
  assert.equal(arg!.type, 'dropdown', 'a known domain is picked, not typed');
  assert.deepEqual(arg!.values?.map((v) => v.id), ['2', '4', '5', '6', '47']);
  // Labelled from the read's own nine-mode domain, for the same reason the setter's four are: a dropdown
  // of bare integers beside a picker that says "schedule" would be two names for one thing.
  assert.deepEqual(arg!.values?.map((v) => v.label.en), ['schedule', 'custom2', 'custom3', 'off', 'geo']);

  // Disjoint from, and together exhaustive of, what the tile's SET card offers.
  const settable = valueCapabilitiesForTile('station')
    .find((v) => v.capabilityId === 'eufy_arming_armingmode')!
    .setValues!.map((v) => v.id);
  assert.deepEqual(settable.filter((id) => arg!.values!.some((v) => v.id === id)), [], 'no mode on both cards');
  assert.deepEqual(
    [...settable, ...arg!.values!.map((v) => v.id)].map(Number).sort((a, b) => a - b),
    [0, 1, 2, 3, 4, 5, 6, 47, 63],
    'between them the two cards name every mode the station can report',
  );
});

test('the qualification is a raw-arg call that only succeeds on the confirming event', () => {
  // Two things make this card an experiment rather than a control, and both are what the driver reads to
  // decide how to run it. `rawArg` because the SDK publishes no argument for `qualifyMode` — stating one
  // would auto-offer an unconfirmed wire on every consumer's surface — so the app supplies the domain and
  // passes the chosen integer straight through. And `confirm`, because the dispatch resolves when the
  // frame is on the wire, which for a mode nobody has a capture of proves nothing: a hub that silently
  // drops it looks exactly like one that applied it. `armingModeChanged` is the evidence, since the SDK
  // emits it only once its own readback converged on the mode that was asked for.
  const card = offeredActions('station').find((a) => a.id === QUALIFY_MODE_ACTION_ID)!;
  assert.equal(card.rawArg, QUALIFY_MODE_ARG);
  assert.equal(card.autocomplete, undefined, 'the domain is fixed, so there is no catalog to fill it from');
  assert.equal(card.repeat, undefined, 'one send per run — repeating a probe would muddle the answer');
  assert.equal(card.confirm?.event, 'armingModeChanged');
  // Longer than the SDK's own 20s convergence budget, or a mode that DID work would be reported dead.
  assert.ok((card.confirm?.withinMs ?? 0) > 20_000, 'the wait must outlast the SDK convergence window');

  // No other card on the tile claims an event as its evidence: a control that reports its effect on the
  // wire is finished when the wire takes it, and holding one open for 22s would be a Flow that stalls.
  const confirmed = offeredActions('station').filter((a) => a.confirm);
  assert.deepEqual(confirmed.map((a) => a.id), [QUALIFY_MODE_ACTION_ID]);
});

test('the qualification card reached the generated compose file, with a sentence Homey will accept', () => {
  // `verified` validation requires a `titleFormatted` on any card that takes an argument, and this one's
  // sentence has to say what the card does rather than what it sets — it is the one action whose value is
  // the answer. Read off the generated file rather than the table, because the file is what Homey loads.
  const actions = (JSON.parse(readFileSync('drivers/station/driver.flow.compose.json', 'utf8')) as {
    actions: { id: string; titleFormatted?: { en: string }; args?: { name: string; values?: { id: string }[] }[] }[];
  }).actions;
  const card = actions.find((a) => a.id === QUALIFY_MODE_ACTION_ID);
  assert.ok(card, 'run `npm run gen:flow`');
  assert.match(card!.titleFormatted!.en, new RegExp(`\\[\\[${QUALIFY_MODE_ARG}\\]\\]`));
  assert.deepEqual(card!.args?.[0]?.values?.map((v) => v.id), ['2', '4', '5', '6', '47']);
});

test('the guard-mode picker on the tile stays a readout', () => {
  // The capability holds nine values and accepts four, so a movable picker would offer five options that
  // refuse. It keeps `setable: false` and the Flow card is the write path — which is the whole reason
  // `setValues` exists rather than just widening the capability.
  execSync('npx tsx tools/gen-capabilities.ts --check');
  const def = JSON.parse(readFileSync('.homeycompose/capabilities/eufy_arming_armingmode.json', 'utf8')) as {
    setable: boolean;
    uiComponent: string;
    values: { id: string }[];
  };
  assert.equal(def.setable, false);
  assert.equal(def.uiComponent, 'sensor');
  assert.equal(def.values.length, 9, 'the readout still shows every mode the device can report');
});

test('the generated capability file matches: nine values, not setable', () => {
  execSync('npx tsx tools/gen-capabilities.ts --check');
  const def = JSON.parse(readFileSync('.homeycompose/capabilities/eufy_arming_armingmode.json', 'utf8')) as {
    setable: boolean;
    uiComponent: string;
    values: { id: string }[];
  };
  assert.equal(def.setable, false);
  assert.equal(def.uiComponent, 'sensor', 'a picker the user cannot move is a control that does nothing');
  assert.deepEqual(def.values.map((v) => v.id), ['0', '1', '2', '3', '4', '5', '6', '47', '63']);
});

// ── write-only members ──

/** A HomeBase that published its alarm-volume setter, as `describe()` shapes it. */
const withVolume: Detail = {
  capability: 'siren',
  accessor: 'siren',
  reads: [],
  actions: [{ name: 'setAlarmVolume', args: [{ name: 'alarmVolume' }] }],
};

test('a HomeBase gets its alarm volume, which no read reports', () => {
  const { capabilities, bindings } = capabilitiesFor({ details: [withVolume] });
  assert.deepEqual(capabilities, ['eufy_siren_alarmvolume']);
  const binding = bindings.get('eufy_siren_alarmvolume')!;
  assert.ok(binding.writable);
  assert.deepEqual(binding.setter, { method: 'setAlarmVolume', arg: 'alarmVolume' });
});

test('the write goes through the setter, because there is no property name to resolve', () => {
  // `setProperty` resolves a name in the flat property namespace; a write-only member is not in it.
  assert.ok(capabilitiesFor({ details: [withVolume] }).bindings.get('eufy_siren_alarmvolume')!.setter);
});

test('a device that did not publish the setter gets no capability', () => {
  const without: Detail = { capability: 'siren', accessor: 'siren', reads: [], actions: [] };
  assert.deepEqual(capabilitiesFor({ details: [without] }).capabilities, []);
});

test('only wire-verified write-only members are offered at all', () => {
  // The SDK installs no setter for an `unverified` member — an AIoT write is fire-and-forget, so a
  // wrong frame looks exactly like success. 23 of the 29 are unverified, and none may reach a file.
  for (const capability of ['vacuum_clean', 'vacuum_dock', 'lock']) {
    assert.deepEqual(writeOnlyMembers(capability), [], `${capability} offers an unverified write`);
  }
  assert.deepEqual(
    writeOnlyMembers('siren').map((w) => w.member),
    ['alarmVolume'],
  );
});

test('every offered write-only member names the setter the SDK actually installs', () => {
  // The convention is `writeAs ?? set<Member>`, and `light.spotlightEnabled` is the member that
  // renames itself — deriving the setter without honouring `writeAs` would give a capability that
  // binds to nothing on every device that has it.
  const members = (CAPABILITY_MODULES as unknown as Record<string, { members: Record<string, { writeAs?: string }> }>);
  for (const capability of ['siren', 'audio', 'camera', 'light']) {
    for (const wo of writeOnlyMembers(capability)) {
      const writeAs = members[capability]!.members[wo.member]!.writeAs;
      assert.equal(wo.setter, writeAs ?? `set${wo.member[0]!.toUpperCase()}${wo.member.slice(1)}`, wo.member);
      // The ARGUMENT keeps the member's own name even where the setter is renamed — `describeWrite`
      // derives it from the member key, not from the setter.
      assert.equal(wo.arg, wo.member);
    }
  }
  // spotlightEnabled graduated: the SDK verified a live READ for it (param 1403), so it is no
  // longer write-only at all — pinned so a regression back to write-only is noticed here.
  assert.equal(writeOnlyMembers('light').find((w) => w.member === 'spotlightEnabled'), undefined);
});

test('the five verified write-only members are the ones we expect', () => {
  const all = ['siren', 'audio', 'camera', 'light', 'smart_light', 'doorbell', 'contact', 'motion']
    .flatMap((c) => writeOnlyMembers(c).map((w) => `${w.capability}.${w.member}`))
    .sort();
  assert.deepEqual(all, [
    'audio.promptVolume',
    'audio.ringtoneVolume',
    'camera.privacy',
    'light.colorTemp',
    'siren.alarmVolume',
  ]);
});

test('a write-only value is never charted', () => {
  // Insights plots a value over time; this one is only ever what Homey last wrote, so the chart would
  // be a flat line at the last write.
  const def = JSON.parse(readFileSync('.homeycompose/capabilities/eufy_siren_alarmvolume.json', 'utf8')) as {
    insights: boolean;
    setable: boolean;
    uiComponent: string;
    min: number;
    max: number;
  };
  assert.equal(def.insights, false);
  assert.equal(def.setable, true);
  assert.equal(def.uiComponent, 'slider');
  assert.deepEqual([def.min, def.max], [0, 100]);
});
