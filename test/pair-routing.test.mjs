import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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
  for (const [file, literals] of [
    ['captcha.html', ['Verification image', 'Characters', 'Continue']],
    ['country.html', ['Where is your eufy account?', 'Country', 'Continue']],
  ]) {
    const html = readFileSync(`drivers/camera/pair/${file}`, 'utf8');
    for (const literal of literals) {
      assert.ok(html.includes(`>${literal}<`), `${file} is missing the literal: ${literal}`);
    }
  }
});
