import { test, vi } from 'vitest';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { AuthState, nextPairView } from '../lib/session.js';
import { EufyDriverBase } from '../lib/driver-base.js';

vi.mock('homey', () => {
  class Base {}
  return { default: { Driver: Base, Device: Base, App: Base } };
});

/** A custom pair view with its HTML comments removed, so prose about markup is not read as markup. */
function markup(view) {
  return readFileSync(`.homeycompose/drivers/pair/${view}/index.html`, 'utf8').replace(/<!--[\s\S]*?-->/g, '');
}

test('a successful sign-in goes to the device list when pairing', () => {
  assert.equal(nextPairView(AuthState.Ok, 'pair'), 'list_devices');
});

test('a successful sign-in ends the session when repairing', () => {
  // Repair exists to fix the sign-in; there is no device to pick.
  assert.equal(nextPairView(AuthState.Ok, 'repair'), 'done');
});

test('a captcha challenge goes to the captcha view in both modes', () => {
  assert.equal(nextPairView(AuthState.Captcha, 'pair'), 'captcha');
  assert.equal(nextPairView(AuthState.Captcha, 'repair'), 'captcha');
});

test('a 2FA challenge goes to the pincode view in both modes', () => {
  assert.equal(nextPairView(AuthState.TwoFactor, 'pair'), 'pincode');
  assert.equal(nextPairView(AuthState.TwoFactor, 'repair'), 'pincode');
});

test('a failed or unstarted sign-in returns to the credentials view, never a dead spinner', () => {
  for (const state of [AuthState.Fresh, AuthState.Pending, AuthState.Reauth, undefined, 'nonsense']) {
    assert.equal(nextPairView(state, 'pair'), 'login_credentials');
  }
});

test('every view the router can return exists in the composed pair or repair flow', () => {
  const app = JSON.parse(readFileSync('app.json', 'utf8'));
  const driver = app.drivers.find((d) => d.id === 'camera');
  const pair = new Set(driver.pair.map((v) => v.id));
  const repair = new Set(driver.repair.map((v) => v.id));

  const states = [AuthState.Ok, AuthState.Captcha, AuthState.TwoFactor, AuthState.Fresh, AuthState.Pending];
  for (const state of states) {
    assert.ok(pair.has(nextPairView(state, 'pair')), `pair flow has no "${nextPairView(state, 'pair')}"`);
    assert.ok(repair.has(nextPairView(state, 'repair')), `repair flow has no "${nextPairView(state, 'repair')}"`);
  }
});

test('every driver ships the same pair flow, with only the three views Homey has no template for', () => {
  // Homey has a template for everything else; a country picker, a captcha and the migration greeting
  // are the three it does not.
  const app = JSON.parse(readFileSync('app.json', 'utf8'));
  for (const driver of app.drivers) {
    const custom = driver.pair.filter((v) => !v.template).map((v) => v.id).sort();
    assert.deepEqual(custom, ['captcha', 'country', 'welcome'], `${driver.id} has unexpected custom views: ${custom}`);
  }
});

test('the greeting is the first pair view, and is in no repair flow', () => {
  // It has to come before the country picker to be a greeting at all. And repair is re-authentication
  // for a device that is already here, so whoever reaches it migrated long ago — there is nothing to
  // welcome them back to.
  const app = JSON.parse(readFileSync('app.json', 'utf8'));
  for (const driver of app.drivers) {
    assert.equal(driver.pair[0].id, 'welcome', `${driver.id} does not open on the greeting`);
    assert.ok(
      !driver.repair.some((v) => v.id === 'welcome'),
      `${driver.id} shows the greeting when repairing`,
    );
  }
  assert.ok(
    !existsSync('.homeycompose/drivers/repair/welcome'),
    'the greeting was mirrored into the repair tree',
  );
});

test('the greeting is skipped for anyone who is not migrating', () => {
  // A user who has never had an old eufy app must not meet a screen about apps they never had, and
  // repair must not show it at all. The skip has to be in the router rather than the manifest,
  // because a pair flow is a fixed list of views.
  const driver = readFileSync('lib/driver-base.ts', 'utf8');
  const at = driver.indexOf("if (view === 'welcome'");
  assert.notEqual(at, -1, 'nothing decides whether the greeting is shown');
  const branch = driver.slice(at, at + 300);
  assert.ok(branch.includes("mode === 'repair'"), 'repair is not excluded from the greeting');
  assert.ok(branch.includes('this.migrating()'), 'the greeting does not depend on an old app being found');
  assert.ok(branch.includes("session.showView('country')"), 'a skipped greeting has nowhere to go');
});

test('only list_devices declares navigation, so no view shows two buttons', () => {
  // A view with `navigation.next` gets Homey's OWN footer button. Every view in this flow but
  // `list_devices` already has a control of its own — the custom views draw a Continue, and the
  // `login_credentials` and `pincode` templates bring their own submit — so navigation beside one of
  // those renders a SECOND button that walks straight past the thing the view exists to do. The
  // credentials screen showed *Log in* and *Continue*, and Continue went to `loading` without signing
  // in. Those templates call `Homey.nextView()` themselves once their handler answers true.
  //
  // `list_devices` is the exception and keeps it: there Homey's button is the only one, which is the
  // pattern the template is built for.
  const app = JSON.parse(readFileSync('app.json', 'utf8'));
  for (const driver of app.drivers) {
    for (const flow of ['pair', 'repair']) {
      for (const view of driver[flow]) {
        if (view.id === 'list_devices') {
          assert.equal(view.navigation?.next, 'add_devices', `${driver.id} ${flow}/list_devices cannot move on`);
          continue;
        }
        assert.ok(!view.navigation, `${driver.id} ${flow}/${view.id} declares navigation and will show two buttons`);
      }
    }
  }
});

test('the templates that move on by themselves have the right view after them', () => {
  // `login_credentials` and `pincode` call `Homey.nextView()`, which without `navigation` is the next
  // entry of the array.
  const app = JSON.parse(readFileSync('app.json', 'utf8'));
  for (const driver of app.drivers) {
    for (const [flow, end] of [['pair', 'list_devices'], ['repair', 'done']]) {
      const ids = driver[flow].map((v) => v.id);
      assert.equal(ids[ids.indexOf('login_credentials') + 1], 'loading', `${driver.id} ${flow}`);
      assert.equal(ids[ids.indexOf('pincode') + 1], end, `${driver.id} ${flow}`);
    }
  }
  for (const view of ['captcha', 'country', 'welcome']) {
    const html = readFileSync(`.homeycompose/drivers/pair/${view}/index.html`, 'utf8');
    assert.ok(/Homey\.showView\(/.test(html), `${view} has no way out`);
  }
});

/** The real pair handlers over a fake sign-in, and every view the driver pushed. */
async function pairHandlers(mode, state) {
  const auth = { state, login: async () => ({ state }), submitCode: async () => ({ state }) };
  const driver = Object.assign(new EufyDriverBase(), { homey: { app: { session: auth }, __: (key) => key }, log: () => {} });
  const handlers = new Map();
  const pushed = [];
  const session = { setHandler: (event, fn) => handlers.set(event, fn), showView: async (view) => void pushed.push(view) };
  await (mode === 'pair' ? driver.onPair(session) : driver.onRepair(session));
  return { call: (event, data) => handlers.get(event)(data), pushed };
}

test('the login and pincode handlers push no view of their own', async () => {
  // The template steps from the CURRENT view when the answer lands, so a view pushed here made a slow
  // answer step past the code field to the device list, with the sign-in still waiting for the code.
  for (const mode of ['pair', 'repair']) {
    for (const state of [AuthState.TwoFactor, AuthState.Captcha, AuthState.Ok]) {
      const { call, pushed } = await pairHandlers(mode, state);
      assert.equal(await call('login', { username: 'a', password: 'b' }), true);
      assert.equal(await call('pincode', ['1', '2', '3', '4', '5', '6']), true);
      assert.deepEqual(pushed, []);
    }
  }
});

test('the end of the flow goes back to the challenge while the sign-in is unfinished', async () => {
  for (const [mode, end] of [['pair', 'list_devices'], ['repair', 'done']]) {
    const waiting = await pairHandlers(mode, AuthState.Captcha);
    await waiting.call('showView', end);
    assert.deepEqual(waiting.pushed, ['captcha']);
    await assert.rejects(waiting.call('list_devices'), /not_signed_in/);

    const signedIn = await pairHandlers(mode, AuthState.Ok);
    await signedIn.call('showView', end);
    assert.deepEqual(signedIn.pushed, []);
  }
});

test('an account that listed no device is asked for its country again', async () => {
  // A sign-in on the wrong regional server succeeds with an empty account, and there is no device to repair.
  const auth = { state: AuthState.Ok, accountEmpty: false, account: () => ({ country: 'US' }) };
  let records = [];
  const app = { session: auth, client: { getDevices: async () => records } };
  const driver = Object.assign(new EufyDriverBase(), {
    homey: { app, drivers: { getDrivers: () => ({}) }, __: (key) => key },
    log: () => {},
  });
  const handlers = new Map();
  const pushed = [];
  await driver.onPair({ setHandler: (event, fn) => handlers.set(event, fn), showView: async (view) => void pushed.push(view) });
  const show = handlers.get('showView');

  await assert.rejects(handlers.get('list_devices')(), /no_devices/);
  await show('country');
  await show('login_credentials');
  assert.deepEqual(pushed, []);

  // Devices that exist but are not offered here are no reason to ask again.
  records = [{}];
  assert.deepEqual(await handlers.get('list_devices')(), []);
  await show('country');
  assert.deepEqual(pushed, ['loading']);
});

test('no element id is shared between the custom pair views', () => {
  // The bug this pins, and it cost a working country picker: a pair flow's views share one document,
  // so a bare id="submit" in more than one of them makes getElementById return whichever view comes
  // FIRST in the pair array rather than the one whose script is running. Adding the greeting ahead of
  // the country picker did exactly that — the country view renamed, enabled and bound its click to the
  // GREETING's button, while its own Continue stayed disabled with no listener and did nothing.
  //
  // Every id is therefore prefixed with its view's name. This fails the moment one is not.
  const owners = new Map();
  for (const view of ['welcome', 'country', 'captcha']) {
    // Comments stripped first: the block at the top of each view quotes the broken `id="submit"` to
    // say what went wrong, and prose is not markup.
    const html = markup(view);
    for (const m of html.matchAll(/\bid="([A-Za-z0-9_-]+)"/g)) {
      const id = m[1];
      assert.ok(
        id.startsWith(`${view}-`),
        `${view} has an id that is not namespaced to it: "${id}"`,
      );
      assert.ok(!owners.has(id), `"${id}" is in both ${owners.get(id)} and ${view}`);
      owners.set(id, view);
    }
  }
  assert.ok(owners.size >= 15, `only ${owners.size} ids found — has the markup moved?`);
});

test('every id a custom view looks up is one it actually declares', () => {
  // The other half: namespacing the markup but not the getElementById call would leave the lookup
  // returning null, and the view would throw before it rendered anything.
  for (const view of ['welcome', 'country', 'captcha']) {
    const html = markup(view);
    const declared = new Set([...html.matchAll(/\bid="([A-Za-z0-9_-]+)"/g)].map((m) => m[1]));
    const looked = [
      ...html.matchAll(/getElementById\('([A-Za-z0-9_-]+)'\)/g),
      ...html.matchAll(/\btranslate\('([A-Za-z0-9_-]+)'/g),
      ...html.matchAll(/\bfor="([A-Za-z0-9_-]+)"/g),
    ].map((m) => m[1]);
    assert.ok(looked.length, `${view} looks nothing up — has the markup moved?`);
    for (const id of looked) {
      assert.ok(declared.has(id), `${view} looks up "${id}", which it does not declare`);
    }
  }
});

test('a custom view calls Homey.ready() plainly, never as a promise', () => {
  // `Homey.ready()` answers undefined in a pair view — Athom's own scaffold writes it as a bare
  // statement — so `Homey.ready().then(...)` threw a TypeError before the view could populate
  // anything, and the throw sat outside the try that would have shown it. The country dropdown came
  // up empty with no error on it.
  for (const view of ['captcha', 'country', 'welcome']) {
    const html = readFileSync(`.homeycompose/drivers/pair/${view}/index.html`, 'utf8');
    // Comments stripped first: the one above each call quotes the broken form to say what it was.
    const code = html.replace(/^\s*\/\/.*$/gm, '');
    assert.ok(code.includes('Homey.ready();'), `${view} does not call Homey.ready()`);
    assert.ok(!/Homey\.ready\(\)\s*\./.test(code), `${view} chains off Homey.ready()`);
  }
});

test('the country view comes before the credentials view in both flows', () => {
  // The cloud resolves the account's server from the country BEFORE credentials are sent, so asking
  // afterwards would be too late.
  const app = JSON.parse(readFileSync('app.json', 'utf8'));
  for (const driver of app.drivers) {
    for (const flow of ['pair', 'repair']) {
      const ids = driver[flow].map((v) => v.id);
      assert.ok(ids.indexOf('country') < ids.indexOf('login_credentials'), `${driver.id} ${flow}`);
    }
  }
});

test('the country view never preselects a country', () => {
  // The failure this pins, and it cost an afternoon of checking a correct password: with nothing
  // selected the browser shows the FIRST option of a list sorted by name — Afghanistan — and the
  // Netherlands is 136 rows further down. Pressing Continue without scrolling silently chose
  // Afghanistan, which resolved the account to the us-pr server, where a European account does not
  // exist, and the cloud answered "Email address or password incorrect".
  const html = readFileSync('.homeycompose/drivers/pair/country/index.html', 'utf8');
  // A placeholder with no value, selected, and unselectable.
  assert.match(html, /option\.value = ''/, 'no empty-valued placeholder');
  assert.match(html, /option\.disabled = true/, 'the placeholder can be chosen');
  // Continue starts disabled and the submit refuses an empty code, so neither the button nor the
  // handler can act on a country nobody picked.
  assert.match(html, /id="country-submit"[^>]*\bdisabled\b/, 'Continue does not start disabled');
  assert.match(html, /if \(!code\) return fail/, 'submit does not refuse an unpicked country');
  // And the app must not fill one in either: `selected` is whatever was chosen before, or null.
  const driver = readFileSync('lib/driver-base.ts', 'utf8');
  assert.ok(
    driver.includes("selected: this.homey.settings.get('country') ?? null"),
    'the country handler invents a default',
  );
});

test('a rejected sign-in names the country, not just the password', () => {
  // The cloud words a wrong-server lookup and a wrong password identically, so its own message sends
  // the user to check the one thing that was never wrong.
  const driver = readFileSync('lib/driver-base.ts', 'utf8');
  assert.ok(driver.includes("this.homey.__('error.check_country')"), 'the sign-in failure carries no country hint');
  const en = JSON.parse(readFileSync('locales/en.json', 'utf8'));
  assert.ok(en.error.check_country, 'error.check_country is not defined');
  assert.ok(en.pair.country_placeholder, 'pair.country_placeholder is not defined');
});

test('the custom views render readable text even if no translation resolves', () => {
  // The bug this replaces: a view whose every string came from data-i18n rendered blank when the
  // lookups did not resolve, leaving only Homey's own Continue button.
  for (const [view, literals] of [
    ['captcha', ['Verification image', 'Characters', 'Continue']],
    ['country', ['Where is your eufy account?', 'Country', 'Continue']],
    ['welcome', ['Welcome back', 'Continue']],
  ]) {
    // The SOURCE template, not the per-driver copy Compose materialises from it.
    const html = readFileSync(`.homeycompose/drivers/pair/${view}/index.html`, 'utf8');
    for (const literal of literals) {
      assert.ok(html.includes(`>${literal}<`), `${view} is missing the literal: ${literal}`);
    }
  }
});

test('each custom view exists once, as a shared template', () => {
  // Homey Compose materialises `$template` into drivers/<id>/pair/<view>.html for every driver.
  // Those are build output; a copy committed under a driver means the duplication came back.
  const app = JSON.parse(readFileSync('app.json', 'utf8'));
  const custom = new Set();
  for (const driver of app.drivers) {
    for (const flow of ['pair', 'repair']) {
      for (const view of driver[flow]) if (!view.template) custom.add(view.id);
    }
  }
  for (const id of custom) {
    assert.ok(
      existsSync(`.homeycompose/drivers/pair/${id}/index.html`),
      `custom view "${id}" has no shared template`,
    );
  }
  for (const driver of app.drivers) {
    for (const flow of ['pair', 'repair']) {
      assert.ok(
        !execSync(`git ls-files drivers/${driver.id}/${flow}`).toString().trim(),
        `drivers/${driver.id}/${flow} is committed — it is generated by Compose`,
      );
    }
  }
});

test('a removed driver leaves nothing Compose will choke on', () => {
  // The trap: Compose materialises its own copy of every view into `drivers/<id>/pair|repair/`, and
  // those are gitignored — so removing a driver deletes its tracked files and leaves the FOLDER in
  // every existing checkout, holding only generated HTML. Compose then reports
  // `ENOENT … /drivers/<id>/driver.compose.json`, which names the file and not the reason, and git
  // cannot clean it because the contents are ignored. `npm run sync:views` now does.
  const planted = 'drivers/__removed-driver-probe';
  mkdirSync(`${planted}/pair`, { recursive: true });
  writeFileSync(`${planted}/pair/country.html`, '<p>generated</p>');
  try {
    assert.throws(() => execSync('npx tsx tools/sync-pair-views.ts --check', { stdio: 'pipe' }), 'the orphan passed --check');
    execSync('npx tsx tools/sync-pair-views.ts', { stdio: 'pipe' });
    assert.ok(!existsSync(planted), 'the orphan survived a sync');
  } finally {
    rmSync(planted, { recursive: true, force: true });
  }
});

test('a driver being written by hand is not mistaken for a leftover', () => {
  // The half-built driver is the case this must never touch: someone adding `drivers/printer` has a
  // `driver.ts` before they have a compose file, and deleting their work would be unforgivable. Only
  // a folder holding NOTHING but the generated view trees is a leftover.
  const planted = 'drivers/__half-built-probe';
  mkdirSync(`${planted}/pair`, { recursive: true });
  writeFileSync(`${planted}/pair/country.html`, '<p>generated</p>');
  writeFileSync(`${planted}/driver.ts`, '// a driver in progress\n');
  try {
    execSync('npx tsx tools/sync-pair-views.ts', { stdio: 'pipe' });
    assert.ok(existsSync(`${planted}/driver.ts`), 'work in progress was deleted');
  } finally {
    rmSync(planted, { recursive: true, force: true });
  }
});

test('the repair copies are in sync with the pair sources', () => {
  // Compose looks up pair and repair templates in separate trees, so the repair copies are generated
  // from the pair ones. Drift between them is exactly the bug this arrangement removes.
  execSync('npx tsx tools/sync-pair-views.ts --check');
});

test('a paired device is born with the capabilities this unit actually has', () => {
  // Homey creates a device with whatever its DRIVER declares, and nine tiles cannot share one list —
  // so every driver declares none and the whole set used to be installed afterwards, by the reconcile
  // in `connect()`. Naming it on the pair entry means a new device's first tile is already the right
  // one rather than a bare one that fills in while its owner watches.
  const driver = readFileSync('lib/driver-base.ts', 'utf8');
  const entry = driver.slice(driver.indexOf('out.push({'), driver.indexOf('out.push({') + 400);
  assert.ok(
    entry.includes('capabilities: capabilitiesFor(manifest, this.id as Tile, undefined, standalone, !isCloud(this.homey), guardMode).capabilities'),
    'the pair entry names no capabilities, so a new device starts bare',
  );
  // From the SAME function the reconcile reads, not a second list that could disagree with it — the
  // first reconcile after pairing then finds nothing to change.
  const base = readFileSync('lib/device-base.ts', 'utf8');
  assert.ok(
    base.includes('capabilitiesFor(manifest, this.tile, this.deviceDomains(), ownsItsSession(this.eufyApp.client, this.sn), !isCloud(this.homey), this.guardMode)'),
    'the reconcile derives its set elsewhere',
  );
});
