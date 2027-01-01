import { test } from 'vitest';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { CAPABILITY_MODULES } from '@mega-yfue/eufy-sdk';
import { valueCapabilitiesForTile } from '../lib/flow.js';
import {
  STANDARD, capabilitiesFor, guardModeRefusedInstalled, narrowsWrite, shadowedInstalled, offersGuardMode, schemaNarrowsWrite, schemaSetterValues, writeIsNarrowed,
  writeOnlyMembers, type Detail,
} from '../lib/capability-map.js';

/** Every guard mode a station reports, which is now also every one it accepts. */
const ALL_MODES = [0, 1, 2, 3, 4, 5, 6, 47, 63];

/**
 * A HomeBase's guard mode as `describe()` reports it: nine modes, readable and writable.
 *
 * The SDK refused five of the nine until each was qualified against real hardware — see
 * `ARMING_MODE_WIRE`. That is why {@link narrowedStation} still exists beside this: the narrowing
 * MECHANISM is what stops a picker offering an option the device would reject, and it has to keep
 * working whether or not any shipped capability currently needs it.
 */
const station: Detail = {
  capability: 'arming',
  accessor: 'arming',
  reads: [
    { accessor: 'mode', property: 'armingMode', type: 'enum', writable: true, values: ALL_MODES },
  ],
  actions: [{ name: 'setMode', reflects: 'mode', args: [{ values: ALL_MODES }] }],
};

/**
 * The same station with a NARROWER setter — the shape this app shipped while five modes were refused.
 *
 * Synthetic now, and deliberately kept: nothing in the SDK narrows a write any more, so without a
 * fixture the narrowing path would go untested until the next capability needed it and nobody would
 * find out it had rotted.
 */
const narrowedStation: Detail = {
  ...station,
  actions: [{ name: 'setMode', reflects: 'mode', args: [{ values: [0, 1, 63] }] }],
};

const bindings = () => capabilitiesFor({ details: [station] }).bindings;

test('a station gets ONE guard-mode control, not two', () => {
  // `homealarm_state` used to sit beside this. Homey has three alarm states and a station has nine modes,
  // so the mapping meant two pickers on the tile and two SET cards for one thing — tolerable only while
  // eufy's other six modes could not be written and the standard one was the only control that worked.
  const { capabilities } = capabilitiesFor({ details: [station] });
  assert.deepEqual(capabilities, ['eufy_arming_armingmode']);
  assert.ok(!capabilities.includes('homealarm_state'));
});

test('the generated picker fills in, because the SDK’s number is coerced to the option id', () => {
  // The bug this replaces: the SDK stores the enum as a NUMBER and a generated Homey enum declares
  // its option ids as STRINGS, so `setCapabilityValue(id, 0)` was rejected and the picker stayed
  // blank. The primary binding was fixed; the `alsoCustom` one beside it was not.
  const read = bindings().get('eufy_arming_armingmode')!.read!;
  assert.equal(read(0 as never), '0');
  assert.equal(read(63 as never), '63');
});

test('the guard-mode binding is writable, with all nine modes', () => {
  // `EufyDeviceBase.writeHouseMode` is the write path, behind the capability's own listener: away, home
  // and disarmed for the house (`setHouseMode`), the other six as the station's own `armingMode`.
  assert.equal(bindings().get('eufy_arming_armingmode')!.writable, true);
  assert.equal(bindings().get('eufy_arming_armingmode')!.setValues, undefined, 'nothing left to narrow');
});

test('a narrowed setter still keeps the picker read-only — the mechanism, on a synthetic device', () => {
  const b = capabilitiesFor({ details: [narrowedStation] }).bindings.get('eufy_arming_armingmode')!;
  assert.equal(b.writable, false, 'a picker must not offer a value the setter refuses');
  assert.deepEqual(b.setValues, [0, 1, 63], 'and the Flow card carries the narrower domain instead');
});

test('a setter that accepts everything its read reports is not narrowed', () => {
  assert.equal(writeIsNarrowed(station, station.reads![0]!), false);
});

test('the join is on accessor, not property — the two differ here', () => {
  // `reflects` names the member (`mode`); the read names the flat property (`armingMode`). Joining on
  // the wrong one silently finds no setter, which looks exactly like "the SDK published no narrowing".
  assert.equal(narrowedStation.reads![0]!.accessor, 'mode');
  assert.equal(narrowedStation.reads![0]!.property, 'armingMode');
  assert.ok(writeIsNarrowed(narrowedStation, narrowedStation.reads![0]!));
  assert.equal(writeIsNarrowed(narrowedStation, { ...narrowedStation.reads![0]!, accessor: 'armingMode' }), false);
});

test('narrowing needs both domains stated, and a real difference', () => {
  assert.equal(narrowsWrite([0, 1, 63], [0, 1, 63]), false);
  assert.equal(narrowsWrite([0, 1, 63], undefined), false, 'an unstated write domain is not a narrowing');
  assert.equal(narrowsWrite(undefined, [0, 1]), false);
  assert.equal(narrowsWrite([], [0]), false);
  assert.ok(narrowsWrite([0, 1, 63], [0, 63]));
});

test('the SDK accepts every guard mode it reports, and the app offers all of them', () => {
  // This test has fired three times and was right each time — the SDK widened `ArmingMode` to include
  // custom1, then the remaining five, and then dropped the member's `args` entry once read and write
  // agreed (an `args[0].values` beside an `enumValues` means the two DIFFER, so with no narrowing left
  // there was nothing for it to state). That last one is why this reads the DOMAIN rather than the
  // argument: `schemaSetterValues` answers `[]` now, and `narrowsWrite` treats an unstated write domain
  // as no narrowing — which is exactly what keeps the capability writable.
  const arming = CAPABILITY_MODULES.arming as unknown as {
    members: Record<string, { args?: { values?: number[] }[] }>;
    properties?: readonly { name: string; enumValues?: Record<number, string> }[];
  };
  const labels = arming.properties?.find((p) => p.name === 'armingMode')?.enumValues;
  assert.deepEqual(Object.keys(labels ?? {}).map(Number), [0, 1, 2, 3, 4, 5, 6, 47, 63]);
  // No stated write domain, so the read's is the whole of it. A narrowing reappearing here is a real
  // change to what the station accepts, and it should fail this rather than quietly re-fix the picker.
  assert.equal(arming.members.mode!.args, undefined, 'a stated args domain means the SDK narrowed the write again');
  assert.deepEqual(schemaSetterValues('arming', { name: 'armingMode' }), []);
  assert.equal(schemaNarrowsWrite('arming', { name: 'armingMode', enumValues: labels }), false);
  // And this app no longer maps the guard mode onto a standard capability at all.
  assert.equal(STANDARD['arming.armingMode'], undefined, 'homealarm_state is gone — see capability-map.ts');
});

test('one SET card sets the guard mode, and it is the only one', () => {
  // There were two: Homey's own alarm-state card (three states) beside ours. One thing, two controls.
  const card = valueCapabilitiesForTile('station').find((v) => v.capabilityId === 'eufy_arming_armingmode');
  assert.ok(card, 'a HomeBase should offer the guard-mode value card');
  assert.ok(card!.actionId, 'the guard mode should be settable from a Flow');
  // The action offers the nine a station reports, as the condition and trigger do: nothing is narrowed.
  assert.equal(card!.setValues, undefined);
  assert.deepEqual(card!.values?.map((v) => v.label), [
    'Away', 'Home', 'Schedule', 'Custom 1', 'Custom 2', 'Custom 3', 'Off', 'Geo', 'Disarmed',
  ]);
  assert.ok(card!.conditionId && card!.triggerId);
  // The mode in effect is named the same way, not by the SDK's bare identifiers.
  const inEffect = valueCapabilitiesForTile('station').find((v) => v.capabilityId === 'eufy_arming_armingworkingmode');
  assert.deepEqual(inEffect?.values?.map((v) => v.label), card!.values?.map((v) => v.label));
  // And nothing on the station tile carries a `homealarm_state` card any more.
  assert.equal(valueCapabilitiesForTile('station').find((v) => v.capabilityId === 'homealarm_state'), undefined);
});

test('a standalone camera can set its guard mode from a Flow, and an attached one is not offered the card', () => {
  // A standalone Indoor Cam or SoloCam is its own station; the SDK withholds `arming` from one behind a
  // HomeBase. The camera tile used to install the picker with no Flow card beside it.
  const card = valueCapabilitiesForTile('camera').find((v) => v.capabilityId === 'eufy_arming_armingmode');
  assert.ok(card?.actionId && card.conditionId && card.triggerId, 'the camera tile should offer the guard-mode cards');
  assert.equal(card!.filter, 'capabilities=eufy_arming_armingmode', 'only a camera that has the control gets the cards');
});

/**
 * A HomeBase whose cloud record has NOT carried param 1224 yet: the `arming` capability is claimed by the
 * station CODEC, `setMode` installs unconditionally, and the guard-mode READ is gated on the param.
 */
const unreportedStation: Detail = {
  capability: 'arming',
  accessor: 'arming',
  reads: [],
  actions: [{ name: 'setMode', reflects: 'mode', args: [{ name: 'mode', values: ALL_MODES }] }],
};

test('a station whose record carries no guard mode yet still gets the control', () => {
  // The bug, and it is the same shape as the T8410 on/off one: the SDK gates the READ on the device having
  // reported 1224 and installs the SETTER unconditionally, while `arming` itself is claimed by the station
  // codec. So the capability attached, the read did not, and a HomeBase that can be armed showed nothing to
  // arm it with — which stations those were came down to when the account's record was last refreshed, so
  // it appeared for some people and not others.
  // `DRIVEN_WITHOUT_READ` installs the control from the setter alone.
  const { capabilities } = capabilitiesFor({ details: [unreportedStation] }, 'station');
  assert.deepEqual(capabilities, ['eufy_arming_armingmode']);
});

test('the read wins wherever there is one, so the provisional binding never competes', () => {
  // A device that reports the param must keep the reads loop's binding — only that one can publish state.
  const b = capabilitiesFor({ details: [station] }, 'station').bindings.get('eufy_arming_armingmode')!;
  assert.equal(b.driveOnly, undefined);
  assert.equal(b.setter, undefined, 'a readable property is written by name, through setProperty');
});

test('the generated capability file is a real picker: nine values, settable', () => {
  // It was `setable: false` / `uiComponent: sensor` while five modes could not be sent — a picker the
  // user cannot move is a control that does nothing, so a readout was the honest surface. With every mode
  // confirmed it becomes the station's one guard-mode control, movable from the device page.
  execSync('npx tsx tools/gen-capabilities.ts --check');
  const def = JSON.parse(readFileSync('.homeycompose/capabilities/eufy_arming_armingmode.json', 'utf8')) as {
    setable: boolean;
    uiComponent: string;
    values: { id: string }[];
  };
  assert.equal(def.setable, true);
  assert.equal(def.uiComponent, 'picker');
  assert.deepEqual(def.values.map((v) => v.id), ['0', '1', '2', '3', '4', '5', '6', '47', '63']);
});

// ── write-only members ──

/** A HomeBase that published its alarm-volume setter and has not reported a volume, as `describe()` shapes it. */
const withVolume: Detail = {
  capability: 'siren',
  accessor: 'siren',
  reads: [],
  actions: [{ name: 'setAlarmVolume', args: [{ name: 'alarmVolume' }] }],
};

test('a HomeBase that has not reported its alarm volume still gets the slider', () => {
  const { capabilities, bindings } = capabilitiesFor({ details: [withVolume] });
  assert.deepEqual(capabilities, ['eufy_siren_alarmvolume']);
  const binding = bindings.get('eufy_siren_alarmvolume')!;
  assert.ok(binding.writable);
  assert.deepEqual(binding.setter, { method: 'setAlarmVolume', arg: 'alarmVolume' });
});

test('the write goes through the setter, because the unit reports no property to resolve', () => {
  assert.ok(capabilitiesFor({ details: [withVolume] }).bindings.get('eufy_siren_alarmvolume')!.setter);
});

test('a HomeBase that reports its alarm volume is read, on the same capability', () => {
  const reads = [{ accessor: 'alarmVolume', property: 'alarmVolume', type: 'number', kind: 'percent', writable: true }];
  const reported = { ...withVolume, reads } as Detail;
  const binding = capabilitiesFor({ details: [reported] }, 'station').bindings.get('eufy_siren_alarmvolume')!;
  assert.deepEqual([binding.accessor, binding.writable, binding.driveOnly], ['alarmVolume', true, undefined]);
});

test('a device that did not publish the setter gets no capability', () => {
  const without: Detail = { capability: 'siren', accessor: 'siren', reads: [], actions: [] };
  assert.deepEqual(capabilitiesFor({ details: [without] }).capabilities, []);
});

test('only wire-verified write-only members are offered at all', () => {
  // The SDK installs no setter for an `unverified` member — an AIoT write is fire-and-forget, so a
  // wrong frame looks exactly like success. 23 of the 29 are unverified, and none may reach a file.
  for (const capability of ['vacuum_clean', 'vacuum_dock', 'lock', 'siren']) {
    assert.deepEqual(writeOnlyMembers(capability), [], `${capability} offers an unverified write`);
  }
  assert.deepEqual(
    writeOnlyMembers('audio').map((w) => w.member).sort(),
    ['ringtoneVolume'],
  );
  // promptVolume graduated: the SDK reads it back (param 1292), so it is no longer write-only.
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

test('the three verified write-only members are the ones we expect', () => {
  const all = ['siren', 'audio', 'camera', 'light', 'smart_light', 'doorbell', 'contact', 'motion']
    .flatMap((c) => writeOnlyMembers(c).map((w) => `${w.capability}.${w.member}`))
    .sort();
  assert.deepEqual(all, [
    'audio.ringtoneVolume',
    'camera.privacy',
    'light.colorTemp',
  ]);
});

test('a write-only value is never charted', () => {
  // Insights plots a value over time; this one is only ever what Homey last wrote, so the chart would
  // be a flat line at the last write.
  const def = JSON.parse(readFileSync('.homeycompose/capabilities/eufy_audio_ringtonevolume.json', 'utf8')) as {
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

const HOMEBASE = 'T8010P0000000000';
const ATTACHED = 'T8113P0000000000';
const STANDALONE = 'T8410P0000000000';

test('a HomeBase offers the guard mode only once something is attached to it', () => {
  const alone = [{ sn: HOMEBASE, stationSn: HOMEBASE }];
  const withCamera = [...alone, { sn: ATTACHED, stationSn: HOMEBASE }];
  assert.equal(offersGuardMode(HOMEBASE, 'station', true, alone), false);
  assert.equal(offersGuardMode(HOMEBASE, 'station', true, withCamera), true);
  // An account list that could not be read decides nothing.
  assert.equal(offersGuardMode(HOMEBASE, 'station', true, undefined), undefined);
});

test('a device offers the guard mode only when it is its own station', () => {
  const devices = [
    { sn: HOMEBASE, stationSn: HOMEBASE },
    { sn: ATTACHED, stationSn: HOMEBASE },
    { sn: STANDALONE, stationSn: STANDALONE },
  ];
  assert.equal(offersGuardMode(STANDALONE, 'camera', true, devices), true);
  assert.equal(offersGuardMode(ATTACHED, 'camera', false, devices), false);
  assert.equal(offersGuardMode(ATTACHED, 'camera', undefined, devices), undefined);
});

test('a unit that does not offer the guard mode gets no picker, and loses one it already has', () => {
  assert.deepEqual(capabilitiesFor({ details: [station] }, undefined, undefined, undefined, true, false).capabilities, []);
  assert.deepEqual(
    capabilitiesFor({ details: [station] }, undefined, undefined, undefined, true, true).capabilities,
    ['eufy_arming_armingmode'],
  );
  const installed = ['eufy_arming_armingmode', 'measure_battery'];
  assert.deepEqual(guardModeRefusedInstalled(installed, false), ['eufy_arming_armingmode']);
  assert.deepEqual(guardModeRefusedInstalled(installed, undefined), []);
  assert.deepEqual(guardModeRefusedInstalled(installed, true), []);
});

/**
 * A doorbell as `describe()` reports it: `doorbell` READS `ringtoneVolume`, published read-only
 * because its setter is not on `doorbell`, and `audio` publishes the write-only setter for it.
 */
const doorbell: Detail[] = [
  {
    capability: 'audio',
    accessor: 'audio',
    reads: [],
    actions: [{ name: 'setRingtoneVolume', args: [{ name: 'ringtoneVolume' }] }],
  },
  {
    capability: 'doorbell',
    accessor: 'doorbell',
    reads: [{ accessor: 'ringtoneVolume', property: 'ringtoneVolume', type: 'number', writable: false, kind: 'percent', unit: '%' }],
    actions: [],
  },
];

test('a write-only member the device already reads and writes is one row, not two', () => {
  const { capabilities, bindings } = capabilitiesFor({ details: doorbell }, 'doorbell');
  assert.ok(capabilities.includes('eufy_doorbell_ringtonevolume'));
  assert.ok(!capabilities.includes('eufy_audio_ringtonevolume'));
  assert.equal(bindings.get('eufy_doorbell_ringtonevolume')!.writable, true);
  assert.deepEqual(
    shadowedInstalled(['eufy_audio_ringtonevolume', 'eufy_doorbell_ringtonevolume', 'eufy_audio_promptvolume'], bindings),
    ['eufy_audio_ringtonevolume'],
  );
});

test('a read whose setter no capability of the device publishes stays read-only', () => {
  const { bindings } = capabilitiesFor({ details: [doorbell[1]!] }, 'doorbell');
  assert.equal(bindings.get('eufy_doorbell_ringtonevolume')!.writable, false);
});

test('the write-only member stays where nothing on the device reads its property', () => {
  const { capabilities, bindings } = capabilitiesFor({ details: [doorbell[0]!] }, 'doorbell');
  assert.ok(capabilities.includes('eufy_audio_ringtonevolume'));
  assert.deepEqual(shadowedInstalled(['eufy_audio_ringtonevolume'], bindings), []);
});
