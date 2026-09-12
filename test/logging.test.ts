import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

/** Every TypeScript source the app ships, so an invariant can be checked against all of it. */
function sources() {
  const files = ['app.ts'];
  for (const dir of ['lib', 'widgets/guard']) {
    for (const name of readdirSync(dir)) if (name.endsWith('.ts')) files.push(`${dir}/${name}`);
  }
  for (const driver of readdirSync('drivers')) files.push(`drivers/${driver}/driver.ts`, `drivers/${driver}/device.ts`);
  return files.map((file) => [file, readFileSync(file, 'utf8')] as const);
}

test('no log or error method is handed over unbound', () => {
  // `.catch(this.error)` passes the method without its receiver. It was survivable while `error` was
  // Homey's own, and it stopped being survivable the moment `EufyDeviceBase` overrode `log`/`error` to
  // put the device's NAME on the line: the override reads `this.getName()`, so an unbound call throws
  // — inside a catch block, turning an error being reported into an error being raised.
  for (const [file, code] of sources()) {
    for (const bad of ['.catch(this.error)', '.then(this.log)', '.catch(this.log)']) {
      assert.ok(!code.includes(bad), `${file} hands over ${bad} without a receiver`);
    }
  }
});

test('a device names itself in its own log lines', () => {
  // Homey prefixes a device's log with `[Device:<uuid>]` and nothing in the SDK composes that prefix,
  // so the name cannot replace the uuid — it sits beside it. Without this, "adding capability
  // volume_mute" identifies the device only by a uuid nobody can match to a camera.
  const base = readFileSync('lib/device-base.ts', 'utf8');
  assert.match(base, /override log\(\.\.\.args: unknown\[\]\): void/, 'log is not overridden');
  assert.match(base, /override error\(\.\.\.args: unknown\[\]\): void/, 'error is not overridden');
  assert.match(base, /\[\$\{name\}\]/, 'the name is not put on the line');
  // Guarded: a logger that throws is worse than one that says less, and several callers are in catch
  // blocks already.
  const labelled = base.slice(base.indexOf('private labelled('));
  assert.ok(labelled.slice(0, 300).includes('catch'), 'getName() is not guarded');
});

test('a capability sync stands aside while a reconcile is installing', () => {
  // `addCapability` is an awaited round trip per id, and none of them is visible in
  // `getCapabilities()` until it lands — so a sync taken during a reconcile finds every capability
  // still missing and starts a reconcile of its own. On real hardware a doorbell coming up logged
  // "capability set changed" nine times in a fifth of a second and added the same capability eleven
  // times. The guard is what keeps that storm out; deleting it brings the storm back.
  const base = readFileSync('lib/device-base.ts', 'utf8');
  const sync = base.slice(base.indexOf('private async syncCapabilities('));
  assert.ok(sync.slice(0, 600).includes('this.reconciler.busy'), 'syncCapabilities runs during a reconcile');
});
