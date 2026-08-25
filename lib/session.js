/**
 * The app's login state machine.
 *
 * One session for the whole app: drivers drive this during pairing rather than holding credentials of
 * their own. The states mirror what the SDK's `login()` / `solveCaptcha()` / `submitVerifyCode()` can
 * answer, plus the two the app owns — `fresh` (nothing tried yet) and `reauth` (a session that WAS
 * good and is being silently re-established).
 *
 *   fresh ──credentials──► pending ──┬──► ok
 *                                    ├──► require_captcha ──answer──┐
 *                                    └──► require_2fa ─────code─────┤
 *                                                                   ▼
 *   ok ──sessionExpired──► reauth ──(automatic)──► ok | require_2fa
 */

import { EufyMega, FileSessionStore, LoginStatus } from '@mega-yfue/eufy-sdk';
import { openudid } from './identity.js';
import { normaliseCountry } from './region.js';

export const AuthState = {
  Fresh: 'fresh',
  Pending: 'pending',
  Captcha: 'require_captcha',
  TwoFactor: 'require_2fa',
  Reauth: 'reauth',
  Ok: 'ok',
};

/**
 * Which pair view a session state should lead to.
 *
 * Pure, and exported, because this is the whole branching decision of the pair flow — a captcha, a
 * 2FA code, both or neither — and it is worth testing without a Homey to run it on.
 *
 * @param {string} state an {@link AuthState}
 * @param {'pair'|'repair'} mode
 * @returns {string} the view id to show
 */
export function nextPairView(state, mode) {
  switch (state) {
    case AuthState.Captcha:
      return 'captcha';
    case AuthState.TwoFactor:
      return 'pincode';
    case AuthState.Ok:
      // Repair exists to fix the sign-in, so it is finished the moment the sign-in works.
      return mode === 'repair' ? 'done' : 'list_devices';
    default:
      // Failed, or never started. Back to the credentials view rather than a dead loading spinner.
      return 'login_credentials';
  }
}

/** Credentials live in app settings, never in `env.json` — that file ships inside the bundle. */
const SETTINGS = { email: 'email', password: 'password', country: 'country' };

/** Backoff after a failed login. The cloud answers rapid retries with a captcha or a cooldown. */
const BACKOFF_MS = [5_000, 15_000, 60_000, 300_000];

export class Session {
  /**
   * @param {object} opts
   * @param {import('homey').App} opts.app the Homey App, for settings, timers and logging
   * @param {string} [opts.sessionPath] where the SDK persists its token
   */
  constructor({ app, sessionPath }) {
    this.app = app;
    this.homey = app.homey;
    this.sessionPath = sessionPath;
    this.state = AuthState.Fresh;
    /** Challenge payload for the current state: `{ image, retry }` or `{ method }`. */
    this.challenge = undefined;
    this.eufy = undefined;
    this.failures = 0;
    this.listeners = new Set();
  }

  /** Subscribe to state changes. Returns an unsubscribe function. */
  onChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  #set(state, challenge) {
    this.state = state;
    this.challenge = challenge;
    this.app.log(`[session] → ${state}`);
    for (const fn of this.listeners) {
      try {
        fn(this.status());
      } catch (err) {
        this.app.error('[session] listener threw', err);
      }
    }
  }

  /** The current auth state, shaped for a pair view. */
  status() {
    return { state: this.state, ...(this.challenge ?? {}) };
  }

  get client() {
    return this.eufy;
  }

  /** Credentials as stored, or `undefined` when the app has never been configured. */
  credentials() {
    const email = this.homey.settings.get(SETTINGS.email);
    const password = this.homey.settings.get(SETTINGS.password);
    if (!email || !password) return undefined;
    return { email, password, country: normaliseCountry(this.homey.settings.get(SETTINGS.country)) };
  }

  /**
   * Build the client and attempt a login.
   *
   * Passing credentials stores them; omitting them reuses what is stored, which is the app-start path.
   * Returns the resulting status rather than throwing, because every caller — pair view and app boot
   * alike — has to render a challenge as readily as a success.
   */
  async login(credentials) {
    if (credentials) {
      this.homey.settings.set(SETTINGS.email, credentials.email);
      this.homey.settings.set(SETTINGS.password, credentials.password);
      // The country is NOT taken from here: it is chosen on its own pair view before the sign-in,
      // because the cloud resolves the account's server from it before any credentials are sent.
      if (credentials.country) this.homey.settings.set(SETTINGS.country, normaliseCountry(credentials.country));
    }
    const creds = this.credentials();
    if (!creds) {
      this.#set(AuthState.Fresh);
      return this.status();
    }

    if (!this.eufy) this.#build(creds);
    this.#set(AuthState.Pending);

    try {
      return this.#apply(await this.eufy.login());
    } catch (err) {
      return this.#failed(err);
    }
  }

  /** Answer a captcha challenge. */
  async solveCaptcha(answer) {
    if (!this.eufy) return this.status();
    try {
      return this.#apply(await this.eufy.solveCaptcha(answer));
    } catch (err) {
      return this.#failed(err);
    }
  }

  /** Submit a 2FA code. */
  async submitCode(code) {
    if (!this.eufy) return this.status();
    try {
      return this.#apply(await this.eufy.submitVerifyCode(code));
    } catch (err) {
      return this.#failed(err);
    }
  }

  /**
   * Construct the SDK client.
   *
   * `openudid` is the load-bearing option: without an explicit one the SDK derives it from the e-mail,
   * so this app and the phone app would present the same device identity and each login would displace
   * the other. See lib/identity.js.
   */
  #build(creds) {
    this.eufy = new EufyMega({
      email: creds.email,
      password: creds.password,
      countryCode: creds.country,
      openudid: openudid(this.homey.settings),
      store: this.sessionPath ? new FileSessionStore(this.sessionPath) : undefined,
      ...this.app.clientOptions(),
    });

    // A kicked or expired session is not an error the user must act on — retry it quietly and only
    // surface a challenge if the cloud actually demands one.
    this.eufy.on('sessionExpired', (err) => {
      this.app.log('[session] expired, re-authenticating', err?.message);
      this.#set(AuthState.Reauth);
      this.#retry();
    });

    this.eufy.on('error', (err) => this.app.error('[sdk]', err?.message ?? err));
  }

  #apply(result) {
    // Compare against the SDK's own constants rather than string literals — the SDK asks callers to,
    // and a renamed discriminant then fails loudly at import instead of silently matching nothing.
    switch (result?.status) {
      case LoginStatus.Captcha:
        this.#set(AuthState.Captcha, { image: result.image, retry: result.retry });
        break;
      case LoginStatus.TwoFactor:
        this.#set(AuthState.TwoFactor, { method: result.method });
        break;
      case LoginStatus.Ok:
        this.failures = 0;
        this.#set(AuthState.Ok);
        break;
      default:
        // An unrecognised status is not a success. Treating it as one would present a broken client
        // as a working one; surfacing it keeps the failure visible.
        this.app.error('[session] unrecognised login status', result?.status);
        this.#set(AuthState.Fresh, { error: `Unexpected login status: ${result?.status}` });
        break;
    }
    return this.status();
  }

  #failed(err) {
    this.app.error('[session] login failed', err?.message ?? err);
    this.failures += 1;
    this.#set(AuthState.Fresh, { error: String(err?.message ?? err) });
    return this.status();
  }

  /** Re-drive a login after a backoff. Never loops tightly: failed logins provoke captcha cooldowns. */
  #retry() {
    const delay = BACKOFF_MS[Math.min(this.failures, BACKOFF_MS.length - 1)];
    this.homey.setTimeout(() => {
      this.login().catch((err) => this.app.error('[session] retry failed', err));
    }, delay);
  }

  async destroy() {
    try {
      await this.eufy?.disconnect();
    } catch (err) {
      this.app.error('[session] disconnect failed', err);
    }
    this.listeners.clear();
    this.eufy = undefined;
  }
}
