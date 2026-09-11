import { test } from 'vitest';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { AuthState, nextPairView } from '../lib/session.js';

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

test('every driver ships the same pair flow, with only the two views Homey has no template for', () => {
  // Homey has a template for everything else; a country picker and a captcha are the two it does not.
  const app = JSON.parse(readFileSync('app.json', 'utf8'));
  for (const driver of app.drivers) {
    const custom = driver.pair.filter((v) => !v.template).map((v) => v.id).sort();
    assert.deepEqual(custom, ['captcha', 'country'], `${driver.id} has unexpected custom views: ${custom}`);
  }
});

test('a custom view never declares navigation, so Homey draws no second Continue', () => {
  // A view with `navigation.next` gets Homey's OWN footer button. Our two custom views draw their
  // own Continue — the country one has to, because it must record the choice before moving on — so a
  // navigation entry beside it renders two buttons, one of which walks straight past the question.
  // Templated views are the opposite case: Homey's button is the only one they have.
  const app = JSON.parse(readFileSync('app.json', 'utf8'));
  for (const driver of app.drivers) {
    for (const flow of ['pair', 'repair']) {
      for (const view of driver[flow]) {
        if (view.template) continue;
        assert.ok(!view.navigation, `${driver.id} ${flow}/${view.id} is custom and declares navigation`);
      }
    }
  }
});

test('a custom view calls Homey.ready() plainly, never as a promise', () => {
  // `Homey.ready()` answers undefined in a pair view — Athom's own scaffold writes it as a bare
  // statement — so `Homey.ready().then(...)` threw a TypeError before the view could populate
  // anything, and the throw sat outside the try that would have shown it. The country dropdown came
  // up empty with no error on it.
  for (const view of ['captcha', 'country']) {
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

test('the custom views render readable text even if no translation resolves', () => {
  // The bug this replaces: a view whose every string came from data-i18n rendered blank when the
  // lookups did not resolve, leaving only Homey's own Continue button.
  for (const [view, literals] of [
    ['captcha', ['Verification image', 'Characters', 'Continue']],
    ['country', ['Where is your eufy account?', 'Country', 'Continue']],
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

test('the repair copies are in sync with the pair sources', () => {
  // Compose looks up pair and repair templates in separate trees, so the repair copies are generated
  // from the pair ones. Drift between them is exactly the bug this arrangement removes.
  execSync('npx tsx tools/sync-pair-views.ts --check');
});
