import { test } from 'vitest';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { CAPABILITY_MODULES } from '@mega-yfue/eufy-sdk';
import { capabilitiesFor, narrowsWrite, writeIsNarrowed, type Detail } from '../lib/capability-map.js';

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

test('the SDK still narrows guard mode, and still sends exactly three modes', () => {
  // If a capture lands and the SDK widens ArmingMode, this fails and the picker becomes writable
  // again — which is the change we want to notice rather than discover from a user.
  const mode = (CAPABILITY_MODULES.arming as unknown as { members: Record<string, { args?: { values?: number[] }[] }> })
    .members.mode!;
  assert.deepEqual(mode.args?.[0]?.values, [0, 1, 63]);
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
