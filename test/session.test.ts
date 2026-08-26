import { test } from 'vitest';
import assert from 'node:assert/strict';
import { AuthState, Session, type SessionHost } from '../lib/session.js';

/** Homey's settings, app logging and timers, as much as Session touches. */
function host() {
  const store: Record<string, unknown> = {};
  const timers: (() => void)[] = [];
  const errors: unknown[][] = [];
  const app: SessionHost & { timers: typeof timers; errors: typeof errors; store: typeof store } = {
    store,
    timers,
    errors,
    homey: {
      settings: { get: (k) => store[k], set: (k, v) => { store[k] = v; } },
      // Captured rather than run, so a backoff can be inspected without waiting for it.
      setTimeout: (fn: () => void) => { timers.push(fn); return timers.length; },
    },
    log: () => {},
    error: (...a) => void errors.push(a),
    clientOptions: () => ({}),
  };
  return app;
}

/** A client whose login outcome the test chooses. */
function client(outcomes: unknown[]) {
  const listeners = new Map<string, (p: never) => void>();
  const calls: string[] = [];
  let i = 0;
  const next = () => {
    const out = outcomes[Math.min(i, outcomes.length - 1)];
    i += 1;
    if (out instanceof Error) throw out;
    return out;
  };
  return {
    calls,
    fire(event: string, payload: unknown) { listeners.get(event)?.(payload as never); },
    impl: {
      on(event: string, fn: (p: never) => void) { listeners.set(event, fn); return this; },
      async login() { calls.push('login'); return next(); },
      async solveCaptcha() { calls.push('solveCaptcha'); return next(); },
      async submitVerifyCode() { calls.push('submitVerifyCode'); return next(); },
      async disconnect() { calls.push('disconnect'); },
    },
  };
}

const session = (app: ReturnType<typeof host>, c: ReturnType<typeof client>) =>
  new Session({ app, createClient: () => c.impl as never });

const CREDS = { email: 'user@example.test', password: 'secret' };

test('a session starts fresh and holds no client', () => {
  const s = session(host(), client([]));
  assert.equal(s.state, AuthState.Fresh);
  assert.equal(s.client, undefined);
});

test('logging in with no stored credentials does nothing rather than throwing', async () => {
  const c = client([{ status: 'ok' }]);
  const status = await session(host(), c).login();
  assert.equal(status.state, AuthState.Fresh);
  assert.deepEqual(c.calls, [], 'no client was built for an unconfigured app');
});

test('a successful login reaches ok', async () => {
  const s = session(host(), client([{ status: 'ok' }]));
  assert.equal((await s.login(CREDS)).state, AuthState.Ok);
  assert.ok(s.client, 'the client is available once signed in');
});

test('credentials are persisted so a restart signs in on its own', async () => {
  const app = host();
  await session(app, client([{ status: 'ok' }])).login(CREDS);
  assert.equal(app.store.email, CREDS.email);
  assert.equal(app.store.password, CREDS.password);
  assert.deepEqual(session(app, client([{ status: 'ok' }])).credentials()?.email, CREDS.email);
});

test('an openudid is generated and reused, so the token stays bound to it', async () => {
  const app = host();
  await session(app, client([{ status: 'ok' }])).login(CREDS);
  const first = app.store.openudid;
  assert.match(String(first), /^[0-9a-f]{32}$/);
  await session(app, client([{ status: 'ok' }])).login();
  assert.equal(app.store.openudid, first, 'a new id would mean a new login every restart');
});

test('a captcha challenge is surfaced with its image', async () => {
  const s = session(host(), client([{ status: 'captcha', image: 'data:image/png;base64,AAA', retry: false }]));
  const status = await s.login(CREDS);
  assert.equal(status.state, AuthState.Captcha);
  assert.equal(status.image, 'data:image/png;base64,AAA');
  assert.equal(status.retry, false);
});

test('answering a captcha moves the session on', async () => {
  const c = client([{ status: 'captcha', image: 'x', retry: false }, { status: 'ok' }]);
  const s = session(host(), c);
  await s.login(CREDS);
  assert.equal((await s.solveCaptcha('ABCD')).state, AuthState.Ok);
  assert.deepEqual(c.calls, ['login', 'solveCaptcha']);
});

test('a 2FA challenge is surfaced with its method, and the code completes it', async () => {
  const c = client([{ status: '2fa', method: 'email' }, { status: 'ok' }]);
  const s = session(host(), c);
  const challenge = await s.login(CREDS);
  assert.equal(challenge.state, AuthState.TwoFactor);
  assert.equal(challenge.method, 'email');
  assert.equal((await s.submitCode('123456')).state, AuthState.Ok);
});

test('a rejected login reports the reason instead of pretending to succeed', async () => {
  const s = session(host(), client([new Error('wrong password')]));
  const status = await s.login(CREDS);
  assert.equal(status.state, AuthState.Fresh);
  assert.equal(status.error, 'wrong password');
});

test('the client survives a challenge, because the challenge is answered on it', () => {
  // Session.client is the raw handle: solveCaptcha and submitVerifyCode run on it while the state is
  // deliberately not `ok`. Gating exposure on a completed sign-in is EufyApp.client's job, so a
  // device never reaches a half-authenticated client.
  const c = client([{ status: 'captcha', image: 'x', retry: false }]);
  const s = session(host(), c);
  return s.login(CREDS).then((status) => {
    assert.equal(status.state, AuthState.Captcha);
    assert.ok(s.client, 'the captcha cannot be answered without it');
  });
});

test('an unrecognised status is a failure, not a success', async () => {
  // A client returning something unexpected must not be presented as working.
  const app = host();
  const s = session(app, client([{ status: 'something-new' }]));
  const status = await s.login(CREDS);
  assert.equal(status.state, AuthState.Fresh);
  assert.match(String(status.error), /something-new/);
  assert.ok(app.errors.length > 0, 'and it is reported');
});

test('subscribers see every state change, and can unsubscribe', async () => {
  const c = client([{ status: '2fa', method: 'email' }, { status: 'ok' }]);
  const s = session(host(), c);
  const seen: string[] = [];
  const off = s.onChange((status) => seen.push(status.state));

  await s.login(CREDS);
  assert.deepEqual(seen, [AuthState.Pending, AuthState.TwoFactor]);

  off();
  await s.submitCode('123456');
  assert.deepEqual(seen, [AuthState.Pending, AuthState.TwoFactor], 'no more after unsubscribing');
});

test('a throwing subscriber does not break the state machine', async () => {
  const app = host();
  const s = session(app, client([{ status: 'ok' }]));
  s.onChange(() => { throw new Error('listener blew up'); });
  assert.equal((await s.login(CREDS)).state, AuthState.Ok);
  assert.ok(app.errors.length > 0);
});

test('a kicked session re-authenticates quietly rather than alarming the user', async () => {
  const app = host();
  const c = client([{ status: 'ok' }]);
  const s = session(app, c);
  await s.login(CREDS);

  c.fire('sessionExpired', new Error('kicked'));
  assert.equal(s.state, AuthState.Reauth, 'not an error state');
  assert.equal(app.timers.length, 1, 'the retry is scheduled, not immediate');

  app.timers[0]!();
  await new Promise((r) => setImmediate(r));
  assert.equal(s.state, AuthState.Ok);
});

test('the retry is deferred, because rapid logins provoke a captcha cooldown', async () => {
  const app = host();
  const c = client([{ status: 'ok' }]);
  const s = session(app, c);
  await s.login(CREDS);
  c.fire('sessionExpired', new Error('kicked'));
  // Scheduled through this.homey.setTimeout so it is cleared on app destroy, not the global one.
  assert.equal(app.timers.length, 1);
  assert.deepEqual(c.calls, ['login'], 'nothing retried synchronously');
});

test('an SDK error is reported but does not change the auth state', async () => {
  const app = host();
  const c = client([{ status: 'ok' }]);
  const s = session(app, c);
  await s.login(CREDS);
  c.fire('error', new Error('mqtt dropped'));
  assert.equal(s.state, AuthState.Ok);
  assert.ok(app.errors.some((e) => String(e[0]).includes('[sdk]')));
});

test('destroying disconnects the client and drops it', async () => {
  const c = client([{ status: 'ok' }]);
  const s = session(host(), c);
  await s.login(CREDS);
  await s.destroy();
  assert.ok(c.calls.includes('disconnect'));
  assert.equal(s.client, undefined);
});
