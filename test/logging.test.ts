import { test } from 'vitest';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';

/** Every TypeScript source the app ships, so an invariant can be checked against all of it. */
function sources() {
  const files = ['app.ts'];
  // Every widget, read off disk rather than named: a widget added later is shipped code too, and the
  // list this used to hold went stale the moment a second widget existed.
  const widgets = readdirSync('widgets', { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => `widgets/${entry.name}`);
  for (const dir of ['lib', ...widgets]) {
    for (const name of readdirSync(dir)) if (name.endsWith('.ts')) files.push(`${dir}/${name}`);
  }
  // Tracked files, not a listing of `drivers/`: test/pair-routing.test.ts plants probe folders there
  // while the files run in parallel, and a listing that catches one reads a driver.ts it never had.
  files.push(...execSync("git ls-files -- 'drivers/*/driver.ts' 'drivers/*/device.ts'").toString().split('\n').filter(Boolean));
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

test('a device names itself in its own log lines, and names nothing else', () => {
  // Homey prefixes a device's log with the chain that owns it — `[ManagerDrivers] [Driver:camera]
  // [Device:<uuid>]` — and nothing in the SDK composes that prefix, so it cannot be shortened. What it
  // can be is unused: writing through the APP's logger, which has nothing in front of it, leaves the
  // line carrying the device's name and nothing else. Without this, "adding capability volume_mute"
  // arrives behind two managers and a uuid nobody can match to a camera.
  const base = readFileSync('lib/device-base.ts', 'utf8');
  assert.match(base, /override log\(\.\.\.args: unknown\[\]\): void/, 'log is not overridden');
  assert.match(base, /override error\(\.\.\.args: unknown\[\]\): void/, 'error is not overridden');
  assert.match(base, /\[\$\{name\}\]/, 'the name is not put on the line');
  // Through the app, not through `super` — a `super.log` here is the prefix chain back.
  assert.match(base, /writeUnprefixed\('log', this\.homey\.app,/, 'log does not go around the prefix chain');
  assert.match(base, /writeUnprefixed\('error', this\.homey\.app,/, 'error does not go around the prefix chain');
  // Guarded: a logger that throws is worse than one that says less, and several callers are in catch
  // blocks already.
  const labelled = base.slice(base.indexOf('private labelled('));
  assert.ok(labelled.slice(0, 300).includes('catch'), 'getName() is not guarded');
});

test('a driver logs its tile, not the manager that owns every driver there is', () => {
  // `[ManagerDrivers] [Driver:camera]` names the manager that is the same on every line of every app
  // before it names the one part that differs. The tile alone says as much, in a fifth of the width.
  const base = readFileSync('lib/driver-base.ts', 'utf8');
  assert.match(base, /override log\(\.\.\.args: unknown\[\]\): void/, 'log is not overridden');
  assert.match(base, /override error\(\.\.\.args: unknown\[\]\): void/, 'error is not overridden');
  assert.match(base, /writeUnprefixed\('log', this\.homey\.app,/, 'log does not go around the prefix chain');
  assert.match(base, /writeUnprefixed\('error', this\.homey\.app,/, 'error does not go around the prefix chain');
  assert.match(base, /\[\$\{this\.id\}\]/, 'the tile is not put on the line');
});

test('the fallback logger is the SDK\'s own, so a line is never lost', () => {
  // `writeUnprefixed` falls back when `this.homey.app` is not there yet (startup) or refuses. The
  // fallback has to be `SimpleClass`'s own method — reaching it through `this` instead would come
  // straight back into the override that called it, and a stack overflow inside a catch block is a
  // worse log than a prefixed line.
  for (const file of ['lib/device-base.ts', 'lib/driver-base.ts']) {
    const base = readFileSync(file, 'utf8');
    const prefixed = base.slice(base.indexOf('private get prefixed('));
    const body = prefixed.slice(0, prefixed.indexOf('\n  }'));
    assert.ok(body.includes('super.log(...args)'), `${file} does not fall back to the SDK's own log`);
    assert.ok(body.includes('super.error(...args)'), `${file} does not fall back to the SDK's own error`);
    assert.ok(!body.includes('this.log('), `${file} falls back into the override that called it`);
  }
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

test('a value is never published to a capability the device does not have', () => {
  // The log this exists to stop: six cameras coming up produced pages of `Invalid Capability`, one per
  // reading, for capabilities that were installed correctly a moment later. `this.bindings` is written
  // from the manifest BEFORE the matching `addCapability` calls land — they are a round trip each — so
  // any refresh arriving in that window walks bindings whose capability Homey does not have yet, and
  // `setCapabilityValue` rejects. Nothing was wrong; the log said otherwise on every line.
  const base = readFileSync('lib/device-base.ts', 'utf8');
  const publish = base.slice(base.indexOf('async publish(id: string'));
  // Comments stripped before indexing: the guard's own comment names `setCapabilityValue`, so an
  // ordering check over the raw text would compare against prose rather than against code.
  const code = publish
    .slice(0, 2000)
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n');
  assert.ok(code.includes('if (!this.hasCapability(id)) return;'), 'publish writes to capabilities blind');
  // Before the write, and before `rejected` is touched: marking the id here would silence the log for a
  // genuine type mismatch on the same capability for the life of the process.
  assert.ok(
    code.indexOf('if (!this.hasCapability(id)) return;') < code.indexOf('setCapabilityValue'),
    'the guard runs after the write it is meant to prevent',
  );
});

test('nothing but connect() may publish a device that is still coming up', () => {
  // Holding a device unavailable is pointless if anything else can make it available again. `app.ts`
  // refreshes every device on a timer and the SDK pushes state and availability events throughout
  // startup; each of those reaches `updateAvailability`, which calls `setAvailable()` as soon as the
  // device looks reachable. So a device was published seconds into a capability set that was still
  // arriving, and the remaining rows landed on a tile the user
  // could already touch — which is the thing the settle wait exists to prevent.
  const base = readFileSync('lib/device-base.ts', 'utf8');
  for (const [method, label] of [
    ['async refresh(): Promise<void> {', 'refresh'],
    ['async updateAvailability(): Promise<void> {', 'updateAvailability'],
  ] as const) {
    const at = base.indexOf(method);
    assert.ok(at > 0, `${label} is not declared as expected`);
    assert.ok(
      base.slice(at, at + 400).includes('if (this.preparing) return;'),
      `${label} runs while the device is still coming up`,
    );
  }
  // The bring-up reaches the values through the ungated path, or the gate would stop it doing its own job.
  const connect = base.slice(base.indexOf('private async bringUp(): Promise<void> {'));
  const body = connect.slice(0, connect.indexOf('\n  }\n'));
  assert.ok(body.includes('await this.pull();'), 'connect refreshes through the gated path');
  assert.ok(!body.includes('await this.refresh();'), 'connect refreshes through the gated path');
  // And it WAITS for the app to be ready rather than reading the client and giving up. Reading it
  // found nothing — Homey initialises every device while the app's login is still in flight — so the
  // bring-up did nothing at all and the capability set was installed later, by `reconnectDevices`.
  assert.ok(
    body.includes('await this.eufyApp.whenReady()'),
    'the bring-up no longer waits for the sign-in, so the first pass does nothing again',
  );
  // The gate comes down before the announcement, and every exit lowers it — a device left gated
  // forever is one the refresh loop can never carry again.
  assert.ok(
    body.indexOf('this.preparing = false;') < body.indexOf('await this.setAvailable()'),
    'the device is announced available while still marked as coming up',
  );
  assert.equal(body.split('this.preparing = false;').length - 1, 3, 'not every exit from connect lowers the gate');
});

test('a device coming up says so with a warning, not as unavailable', () => {
  // Homey draws an unavailable device as a greyed "Unavailable" tile without its reason, so every
  // device looked broken for the length of an app start. The "setting up" message rides a warning
  // instead, and every exit from the bring-up clears it.
  const base = readFileSync('lib/device-base.ts', 'utf8');
  const init = base.slice(base.indexOf('override async onInit(): Promise<void> {'));
  const initBody = init.slice(0, init.indexOf('\n  }\n'));
  assert.ok(initBody.includes("this.setWarning(this.homey.__('status.preparing'))"), 'onInit no longer warns');
  assert.ok(!initBody.includes('setUnavailable(this.homey.__(\'status'), 'onInit marks the device unavailable again');
  // Homey greys out a device as "Device Unavailable" until its onInit resolves, so the bring-up is
  // started rather than awaited, and the availability a previous run persisted is cleared first.
  assert.ok(!/await this\.connect\(\)/.test(initBody), 'onInit waits for the bring-up again');
  assert.ok(initBody.includes('void this.connect()'), 'onInit no longer starts the bring-up');
  assert.ok(
    initBody.indexOf('this.setAvailable()') !== -1 && initBody.indexOf('this.setAvailable()') < initBody.indexOf('this.setWarning('),
    'a device left unavailable by the previous run comes back greyed out under the warning',
  );
  const connect = base.slice(base.indexOf('private async bringUp(): Promise<void> {'));
  const body = connect.slice(0, connect.indexOf('\n  }\n'));
  assert.equal(body.split('this.unsetWarning()').length - 1, 3, 'not every exit from connect clears the warning');
});

test('a narrowed write goes through the binding, and is re-checked on the way', () => {
  // A value whose setter accepts fewer values than its read reports has NO capability listener — the
  // capability is read-only, since its picker lists everything the device can report — so its Flow card
  // cannot write by triggering one. `setValue` reaches the binding directly instead, through the same
  // `writeBound` the listener uses, so there is one write path rather than two.
  const base = readFileSync('lib/device-base.ts', 'utf8');
  assert.match(base, /private async writeBound\(/, 'the write path is not extracted');
  const listener = base.slice(base.indexOf('private async writeInstalled('));
  assert.ok(
    listener.slice(0, 400).includes('this.writeBound(id, binding, value)'),
    'the capability listener no longer shares the write path',
  );

  const setValue = base.slice(base.indexOf('async setValue(card: ValueCard'));
  const head = setValue.slice(0, 2400);
  assert.ok(head.includes('binding?.setValues'), 'setValue does not take the narrowed route');
  assert.ok(head.includes('this.writeBound(id, binding,'), 'the narrowed route does not write');
  // Re-checked here rather than trusted from the card: a Flow stores the id a user picked when they built
  // it, and a device that installs a narrower setter than the card was generated against would otherwise
  // send a value the SDK refuses — on a fire-and-forget wire, worse than a refusal someone can read.
  assert.ok(
    head.indexOf('binding.setValues.map(String).includes(String(raw))') < head.indexOf('this.writeBound(id, binding'),
    'the domain is not checked before the write',
  );
});

test('a level the device does not offer is refused whichever control sent it', () => {
  const base = readFileSync('lib/device-base.ts', 'utf8');
  // Every write goes through one place, so a level the device does not offer is refused whichever
  // control sent it — the tile's picker as much as a Flow card.
  const write = base.slice(base.indexOf('private async writeBound('));
  const head = write.slice(0, 700);
  assert.match(head, /deviceDomainFor\(binding\.capability, binding\.property\)/, 'the write is not checked');
  assert.ok(
    head.indexOf('accepts(this.boundField(') < head.indexOf('if (binding.command)'),
    'the check runs after a write has already been dispatched',
  );
});
