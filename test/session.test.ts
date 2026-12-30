import { test } from 'vitest';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  EufyMega,
  type FcmStore,
  type PersistedPush,
  type PersistedSession,
  type SessionStore,
} from '@mega-yfue/eufy-sdk';
import { AuthState, Session, reauthDelayMs, withCause, type SessionHost } from '../lib/session.js';

/** A push registration shaped like the SDK's, every value synthetic. */
const PUSH: PersistedPush = {
  creds: { fid: 'f', androidId: '1', securityToken: '2', fcmToken: 't', refreshToken: 'r', createdAt: 0 },
  persistentIds: ['p1'],
};

/** A persisted session shaped like the SDK's, every value synthetic. */
const SESSION: PersistedSession = {
  account: createHash('sha256').update('user@example.test').digest('hex'),
  userId: '0000000000000000000000000000000000000000',
  authToken: 'token',
  region: 'eu',
  openudid: '00000000000000000000000000000000',
  shareKey: '00000000000000000000000000000000',
  keyIdent: '00000000000000000000000000000000',
  tokenExpiresAt: 0,
  savedAt: 0,
};

/** A rejection as the SDK raises one: the message, plus the rate it asks to be re-authenticated at. */
function rejection(retryAfterMs = 0, contended = false) {
  return Object.assign(new Error('/app/house/get_house_list failed (401/401): token error'), {
    retryAfterMs,
    contended,
  });
}

/** Homey's settings, app logging and timers, as much as Session touches. */
function host() {
  const store: Record<string, unknown> = {};
  const timers: (() => void)[] = [];
  const delays: number[] = [];
  const errors: unknown[][] = [];
  const logs: unknown[][] = [];
  const app: SessionHost & {
    timers: typeof timers;
    delays: typeof delays;
    errors: typeof errors;
    logs: typeof logs;
    store: typeof store;
  } = {
    store,
    timers,
    delays,
    errors,
    logs,
    homey: {
      settings: { get: (k) => store[k], set: (k, v) => { store[k] = v; } },
      // Captured rather than run, so a backoff can be inspected without waiting for it.
      setTimeout: (fn: () => void, ms: number) => { timers.push(fn); delays.push(ms); return timers.length; },
    },
    log: (...a) => void logs.push(a),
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

test('a different account rebuilds the client, rather than signing in as the old one', async () => {
  // The failure this pins, and it reads as a wrong password on a correct one: the SDK client captures
  // e-mail, password and country at construction and never re-reads them, and `login()` used to build
  // one only when there was none. So typing a second account into the pair view stored its credentials
  // and then signed in with the FIRST account's — the cloud's "Email address or password incorrect"
  // being true of what it was sent and silent about what was typed. Nothing recovered short of an app
  // restart.
  const app = host();
  const built: Record<string, unknown>[] = [];
  const c = client([{ status: 'ok' }]);
  const s = new Session({ app, createClient: (o) => { built.push(o); return c.impl as never; } });

  await s.login({ email: 'first@example.test', password: 'one' });
  await s.login({ email: 'second@example.test', password: 'two' });

  assert.equal(built.length, 2, 'the client was not rebuilt for the second account');
  assert.equal(built[0]?.email, 'first@example.test');
  assert.equal(built[1]?.email, 'second@example.test', 'the second login used the first account');
  assert.equal(built[1]?.password, 'two');
  assert.ok(c.calls.includes('disconnect'), 'the replaced client was left open');
});

test('a failed sign-in as someone else puts the working one back', async () => {
  // A mistyped password in Repair used to store the typo, drop the token and close the live client.
  const app = host();
  const built: Record<string, unknown>[] = [];
  const c = client([{ status: 'ok' }, new Error('Email address or password incorrect'), { status: 'ok' }]);
  const s = new Session({ app, createClient: (o) => { built.push(o); return c.impl as never; } });

  await s.login(CREDS);
  app.store.eufySession = SESSION;
  const status = await s.login({ ...CREDS, password: 'typo' });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(status.state, AuthState.Fresh, 'the person who typed it still sees the failure');
  assert.equal(app.store.password, CREDS.password, 'the typo replaced the working password');
  assert.deepEqual(app.store.eufySession, SESSION, 'the working token was dropped');
  assert.equal(built.at(-1)?.password, CREDS.password);
  assert.equal(s.state, AuthState.Ok, 'the previous account was not signed back in');
});

test('a sign-in as someone else abandoned at its code puts the working one back', async () => {
  const app = host();
  const c = client([{ status: 'ok' }, { status: '2fa', method: 'email' }, { status: 'ok' }]);
  const s = new Session({ app, createClient: () => c.impl as never });

  await s.login(CREDS);
  app.store.eufySession = SESSION;
  assert.equal((await s.login({ ...CREDS, email: 'other@example.test' })).state, AuthState.TwoFactor);
  s.abandon();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(app.store.email, CREDS.email, 'the abandoned account stayed stored');
  assert.deepEqual(app.store.eufySession, SESSION, 'the working token was dropped');
  assert.equal(s.state, AuthState.Ok, 'the previous account was not signed back in');
});

test('abandoning a code asked of the same credentials does not sign in again', async () => {
  const app = host();
  const c = client([{ status: 'ok' }, { status: '2fa', method: 'email' }]);
  const s = new Session({ app, createClient: () => c.impl as never });

  await s.login(CREDS);
  await s.login(CREDS);
  s.abandon();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(c.calls.filter((call) => call === 'login').length, 2, 'another code was asked for');
});

test('the same credentials reuse the client, so an ordinary retry costs nothing', async () => {
  const app = host();
  const built: Record<string, unknown>[] = [];
  const c = client([{ status: 'ok' }]);
  const s = new Session({ app, createClient: (o) => { built.push(o); return c.impl as never; } });

  await s.login(CREDS);
  await s.login(CREDS);
  await s.login();

  assert.equal(built.length, 1, 'an unchanged account rebuilt the client');
  assert.ok(!c.calls.includes('disconnect'), 'a live client was closed for no reason');
});

test('changing only the country rebuilds too, because the client captured that as well', async () => {
  // The country picks the regional server the account is looked up on, before any credential is sent.
  // A choice that never reaches the client is a choice that does nothing.
  const app = host();
  const built: Record<string, unknown>[] = [];
  const c = client([{ status: 'ok' }]);
  const s = new Session({ app, createClient: (o) => { built.push(o); return c.impl as never; } });

  await s.login({ ...CREDS, country: 'US' });
  await s.login({ ...CREDS, country: 'NL' });

  assert.equal(built.length, 2, 'the client kept the country it was built with');
  assert.equal(built[0]?.countryCode, 'US');
  assert.equal(built[1]?.countryCode, 'NL');
});

test('a changed account is recorded, so a restart does not restore the previous one', async () => {
  // The digest is persisted rather than held in memory: the SDK restores a saved token in preference
  // to logging in, so an app restarted between changing the credentials and using them would sign in
  // as whoever the stored session belonged to.
  const app = host();
  const c = client([{ status: 'ok' }]);
  await new Session({ app, createClient: () => c.impl as never }).login({ email: 'first@example.test', password: 'one' });
  const first = app.store.credentialDigest;
  assert.match(String(first), /^[0-9a-f]{64}$/, 'no digest was recorded');

  await new Session({ app, createClient: () => c.impl as never }).login({ email: 'second@example.test', password: 'two' });
  assert.notEqual(app.store.credentialDigest, first, 'a different account was not noticed across a restart');
});

test('the push registration is persisted in settings, so a restart reconnects instead of registering again', async () => {
  // Settings, not a file: Homey Cloud has no `/userdata`.
  const app = host();
  const built: Record<string, unknown>[] = [];
  const c = client([{ status: 'ok' }]);
  await new Session({ app, createClient: (o) => { built.push(o); return c.impl as never; } }).login(CREDS);

  const store = built[0]?.pushStore as FcmStore | undefined;
  assert.ok(store, 'the client was built without a push store');
  store.save(PUSH);
  assert.deepEqual(app.store.eufyPush, PUSH, 'the push store does not write to the settings store');
  assert.deepEqual(store.load(), PUSH);
});

test('the session token is persisted in settings, so a restart reuses it', async () => {
  const app = host();
  const built: Record<string, unknown>[] = [];
  const c = client([{ status: 'ok' }]);
  await new Session({ app, createClient: (o) => { built.push(o); return c.impl as never; } }).login(CREDS);

  const store = built[0]?.store as SessionStore | undefined;
  assert.ok(store, 'the client was built without a session store');
  store.save(SESSION);
  assert.deepEqual(app.store.eufySession, SESSION, 'the session store does not write to the settings store');
  store.clear();
  assert.equal(store.load(), null, 'a cleared session still loads');
});

test('a session saved before the SDK recorded its account is restored, not signed in again', async () => {
  // The SDK's own client decides, so this fails too when the SDK changes how it names an account.
  const { account: _account, ...unnamed } = SESSION;
  const saved = { ...unnamed, accountUserId: SESSION.userId, countryCode: 'NL' };
  const app = host();
  app.store.country = 'NL';
  await session(app, client([{ status: 'ok' }])).login({ ...CREDS, email: ' User@example.test' });
  app.store.eufySession = saved;

  let restored: string | undefined;
  await new Session({
    app,
    createClient: (o) => {
      restored = new EufyMega(o as never).api.auth?.authToken;
      return client([{ status: 'ok' }]).impl as never;
    },
  }).login();
  assert.equal(restored, SESSION.authToken, 'the stored session was refused');
});

test('a changed account drops the session and push registration held for the previous one', async () => {
  const app = host();
  const c = client([{ status: 'ok' }]);
  await new Session({ app, createClient: () => c.impl as never }).login({ email: 'first@example.test', password: 'one' });
  app.store.eufySession = SESSION;
  app.store.eufyPush = PUSH;

  await new Session({ app, createClient: () => c.impl as never }).login(CREDS);
  assert.equal(app.store.eufySession, null, "the previous account's session was kept");
  assert.equal(app.store.eufyPush, null, "the previous account's push registration was kept");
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

test('an unattended login that throws is tried again, on the ladder', async () => {
  // A Homey that boots before its router: the stored credentials are fine and the network is not.
  const app = host();
  app.store.email = CREDS.email;
  app.store.password = CREDS.password;
  const c = client([new Error('getaddrinfo ENOTFOUND'), new Error('getaddrinfo ENOTFOUND'), { status: 'ok' }]);
  const s = session(app, c);

  assert.equal((await s.login()).state, AuthState.Fresh);
  app.timers[0]!();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(app.delays, [5_000, 15_000]);
  app.timers[1]!();
  await new Promise((r) => setImmediate(r));
  assert.equal(s.state, AuthState.Ok);
  assert.equal(app.timers.length, 2, 'nothing is scheduled once it is signed in');
});

test('a login from a pair view that throws is not retried behind the person\'s back', async () => {
  const app = host();
  const s = session(app, client([new Error('Email address or password incorrect')]));
  assert.equal((await s.login(CREDS)).state, AuthState.Fresh);
  assert.equal(app.timers.length, 0);
});

test('a pending retry stands down when someone signs in first', async () => {
  const app = host();
  app.store.email = CREDS.email;
  app.store.password = CREDS.password;
  const c = client([new Error('getaddrinfo ENOTFOUND'), { status: 'ok' }]);
  const s = session(app, c);
  await s.login();
  await s.login(CREDS);
  app.timers[0]!();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(c.calls, ['login', 'login'], 'the retry logged in a third time over a working session');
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

test('the realtime channels say whether they are up, not only that they are retrying', async () => {
  // The SDK warns on every reconnect attempt and says nothing when one succeeds, so a broker that
  // accepts the connection and drops it seconds later — another client taking the account's
  // credential over, say — is indistinguishable in the log from one that never answers at all.
  const app = host();
  const c = client([{ status: 'ok' }]);
  await session(app, c).login(CREDS);

  c.fire('connect', undefined);
  c.fire('disconnect', 'close');
  const lines = app.logs.map((l) => String(l[0]));
  assert.ok(lines.some((l) => l.includes('[realtime] broker connected')), lines.join('\n'));
  assert.ok(lines.some((l) => l.includes('broker connection dropped (close)')), lines.join('\n'));
});

test('a flapping broker is counted, not repeated line by line', async () => {
  const app = host();
  const c = client([{ status: 'ok' }]);
  await session(app, c).login(CREDS);

  for (let i = 0; i < 20; i++) {
    c.fire('connect', undefined);
    c.fire('disconnect', 'close');
  }
  const flapping = app.logs.map((l) => String(l[0])).filter((l) => l.startsWith('[realtime]'));
  assert.equal(flapping.length, 2, `twenty cycles must not be twenty pairs of lines:\n${flapping.join('\n')}`);
});

test('an ordinary expiry is re-authenticated on the app\'s own short ladder', () => {
  // Nothing to hold off for: the SDK spent no replacement, so the wait it reports is zero and the first
  // rejection of a session that had been working is worth answering quickly.
  const app = host();
  const c = client([{ status: 'ok' }]);
  const s = session(app, c);
  void s.login(CREDS);

  c.fire('sessionExpired', rejection());
  assert.equal(s.state, AuthState.Reauth);
  assert.deepEqual(app.delays, [5_000]);
});

test('a displaced session waits as long as the SDK asks, not the app\'s five seconds', () => {
  // The failure this pins: a session another client keeps displacing was re-established every five
  // seconds, from outside the SDK's own hold-off — which is the login war that hold-off exists to stop,
  // and repeated logins are what make the cloud start demanding captchas.
  const app = host();
  const c = client([{ status: 'ok' }]);
  const s = session(app, c);
  void s.login(CREDS);

  c.fire('sessionExpired', rejection(600_000, true));

  assert.deepEqual(app.delays, [600_000]);
  const line = app.logs.map((l) => String(l[0])).find((l) => l.includes('another client'));
  assert.ok(line, app.logs.map((l) => String(l[0])).join('\n'));
  assert.ok(line.includes('600s'), line);
});

test('every call rejected on one dead token is one re-authentication, not one each', async () => {
  // A device-list refresh fires several calls at once and each is rejected, so the same rejection
  // reaches the app several times over. One timer, one login.
  const app = host();
  const c = client([{ status: 'ok' }]);
  const s = session(app, c);
  await s.login(CREDS);

  c.fire('sessionExpired', rejection());
  c.fire('sessionExpired', rejection());
  c.fire('sessionExpired', rejection());

  assert.deepEqual(app.delays, [5_000]);
  app.timers[0]!();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(c.calls, ['login', 'login'], 'the burst spent one login, not three');
});

test('a session rejected again right after it was re-established waits longer', async () => {
  const app = host();
  const c = client([{ status: 'ok' }]);
  const s = session(app, c);
  await s.login(CREDS);

  c.fire('sessionExpired', rejection());
  app.timers[0]!();
  await new Promise((r) => setImmediate(r));
  c.fire('sessionExpired', rejection());

  assert.deepEqual(app.delays, [5_000, 15_000], 'the ladder never advanced, so it retried at five seconds forever');
});

test('the wait is the longer of the app\'s ladder and what the rejection asks for', () => {
  assert.equal(reauthDelayMs(1), 5_000);
  assert.equal(reauthDelayMs(2), 15_000);
  assert.equal(reauthDelayMs(3), 60_000);
  assert.equal(reauthDelayMs(4), 300_000);
  assert.equal(reauthDelayMs(9), 300_000, 'the ladder caps rather than running off its end');
  assert.equal(reauthDelayMs(1, 1_800_000), 1_800_000, "the SDK's hold-off wins when it is longer");
  assert.equal(reauthDelayMs(4, 1_000), 300_000, 'and the ladder wins when it is');
});

/** A `SessionExpiredError` as it reaches the process: the SDK's own class, known only by its name. */
function stray(retryAfterMs = 0, contended = false) {
  return Object.assign(rejection(retryAfterMs, contended), { name: 'SessionExpiredError' });
}

test('a session rejection nobody awaited joins the re-authentication ladder instead of crashing', async () => {
  // The failure this pins: the SDK's background device refresh rejects a promise nothing holds, so a
  // dead token surfaced as an unhandled `SessionExpiredError` — a crash report per stale read, and a
  // session the app never learned was gone.
  const app = host();
  const c = client([{ status: 'ok' }]);
  const s = session(app, c);
  await s.login(CREDS);

  assert.equal(s.strayRejection(stray(600_000, true)), true);
  assert.equal(s.strayRejection(stray()), true, 'the rest of the burst is absorbed too');

  assert.equal(s.state, AuthState.Reauth);
  assert.deepEqual(app.delays, [600_000], 'one re-authentication, at the rate the SDK asked for');
});

test('any other unhandled rejection is left to crash', async () => {
  const s = session(host(), client([{ status: 'ok' }]));
  await s.login(CREDS);
  assert.equal(s.strayRejection(new Error('a real bug')), false);
  assert.equal(s.strayRejection('not even an error'), false);
  assert.equal(s.state, AuthState.Ok);
});

test('a stray rejection before sign-in is absorbed without starting a re-authentication', () => {
  const app = host();
  const s = session(app, client([{ status: 'ok' }]));
  assert.equal(s.strayRejection(stray()), true);
  assert.equal(s.state, AuthState.Fresh);
  assert.deepEqual(app.delays, []);
});

test('an SDK error is logged with the error it wraps, so a generic message still names its cause', () => {
  const inner = new Error('Attempted to require "@node-datachannel/linux-arm64-gnu"');
  const outer = new Error("could not load 'node-datachannel'", { cause: inner });
  assert.equal(
    withCause(outer),
    `could not load 'node-datachannel' — caused by: Attempted to require "@node-datachannel/linux-arm64-gnu"`,
  );
});

test('an error with no cause logs as its message alone', () => {
  assert.equal(withCause(new Error('mqtt dropped')), 'mqtt dropped');
  assert.equal(withCause('a bare string'), 'a bare string');
});

test('a cause chain that loops back on itself still ends', () => {
  const a = new Error('a');
  const b = new Error('b', { cause: a });
  (a as { cause?: unknown }).cause = b;
  assert.equal(withCause(a), 'a — caused by: b');
});

test('a sign-in eufy never answered is told apart from one it refused, and logs why', async () => {
  const refused = Object.assign(new AggregateError([]), { code: 'ECONNREFUSED' });
  const app = host();
  const offline = await session(app, client([new TypeError('fetch failed', { cause: refused })])).login(CREDS);
  assert.equal(offline.unreachable, true);
  assert.deepEqual(app.errors.at(-1), ['[session] login failed', 'fetch failed — caused by: ECONNREFUSED']);

  const slow = await session(host(), client([new DOMException('timed out', 'TimeoutError')])).login(CREDS);
  assert.equal(slow.unreachable, true);

  const wrong = await session(host(), client([new Error('Email address or password incorrect')])).login(CREDS);
  assert.equal(wrong.unreachable, undefined, 'a refused password was blamed on the network');
});
