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

import type { EufyMega as EufyMegaClient, LoginResult } from '@mega-yfue/eufy-sdk';
import type { SettingsStore } from './identity.js';

export const AuthState = {
  Fresh: 'fresh',
  Pending: 'pending',
  Captcha: 'require_captcha',
  TwoFactor: 'require_2fa',
  Reauth: 'reauth',
  Ok: 'ok',
} as const;

/** One of the {@link AuthState} values. */
export type AuthStateValue = (typeof AuthState)[keyof typeof AuthState];

/** The auth state plus whatever the current challenge needs, shaped for a pair view. */
export interface AuthStatus {
  state: AuthStateValue;
  /** Captcha challenge image, as a data URI. */
  image?: string;
  /** Whether the captcha is a retry after a wrong answer. */
  retry?: boolean;
  /** How the 2FA code was delivered. */
  method?: string;
  /** Why the last attempt failed, when it did. */
  error?: string;
}

/** Stored credentials, once the user has supplied them. */
export interface Credentials {
  email: string;
  password: string;
  country: string;
}

/** What this needs of the Homey App — narrow, so a test can pass a plain object. */
export interface SessionHost {
  homey: {
    settings: SettingsStore;
    setTimeout(fn: () => void, ms: number): unknown;
  };
  log(...args: unknown[]): void;
  error(...args: unknown[]): void;
  clientOptions(): Record<string, unknown>;
}

/** Builds the SDK client. Injectable so a test can drive the state machine without a network. */
export type ClientFactory = (options: Record<string, unknown>) => EufyMegaClient;

/**
 * Which pair view a session state should lead to.
 *
 * Pure, and exported, because this is the whole branching decision of the pair flow — a captcha, a
 * 2FA code, both or neither — and it is worth testing without a Homey to run it on.
 *
 * @param state an {@link AuthState}
 */
export function nextPairView(state: AuthStateValue | string | undefined, mode: 'pair' | 'repair'): string {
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
const BACKOFF_MS = [5_000, 15_000, 60_000, 300_000] as const;

export class Session {
  private readonly app: SessionHost;
  private readonly homey: SessionHost['homey'];
  private readonly sessionPath: string | undefined;
  /**
   * How the client is constructed. Injectable so a test can drive the whole state machine against a
   * fake — the real one reaches the network on the first call.
   */
  private readonly createClient: ClientFactory;

  state: AuthStateValue = AuthState.Fresh;
  /** Challenge payload for the current state: `{ image, retry }` or `{ method }`. */
  challenge: Omit<AuthStatus, 'state'> | undefined;
  eufy: EufyMegaClient | undefined;
  private failures = 0;
  private readonly listeners = new Set<(status: AuthStatus) => void>();

  /**
   * @param opts.app the Homey App, for settings, timers and logging
   * @param opts.sessionPath where the SDK persists its token
   * @param opts.createClient injectable client factory, for tests
   */
  constructor({
    app,
    sessionPath,
    createClient,
  }: {
    app: SessionHost;
    sessionPath?: string;
    createClient?: ClientFactory;
  }) {
    this.app = app;
    this.homey = app.homey;
    this.sessionPath = sessionPath;
    this.createClient = createClient ?? ((options) => new EufyMega(options as never) as EufyMegaClient);
  }

  /** Subscribe to state changes. Returns an unsubscribe function. */
  onChange(fn: (status: AuthStatus) => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  private set(state: AuthStateValue, challenge?: Omit<AuthStatus, 'state'>): void {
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
  status(): AuthStatus {
    return { state: this.state, ...(this.challenge ?? {}) };
  }

  get client(): EufyMegaClient | undefined {
    return this.eufy;
  }

  /** Credentials as stored, or `undefined` when the app has never been configured. */
  credentials(): Credentials | undefined {
    const email = this.homey.settings.get(SETTINGS.email);
    const password = this.homey.settings.get(SETTINGS.password);
    if (typeof email !== 'string' || typeof password !== 'string' || !email || !password) return undefined;
    return { email, password, country: normaliseCountry(this.homey.settings.get(SETTINGS.country)) };
  }

  /**
   * Build the client and attempt a login.
   *
   * Passing credentials stores them; omitting them reuses what is stored, which is the app-start path.
   * Returns the resulting status rather than throwing, because every caller — pair view and app boot
   * alike — has to render a challenge as readily as a success.
   */
  async login(credentials?: Partial<Credentials>): Promise<AuthStatus> {
    if (credentials) {
      if (credentials.email !== undefined) this.homey.settings.set(SETTINGS.email, credentials.email);
      if (credentials.password !== undefined) this.homey.settings.set(SETTINGS.password, credentials.password);
      // The country is NOT taken from here: it is chosen on its own pair view before the sign-in,
      // because the cloud resolves the account's server from it before any credentials are sent.
      if (credentials.country) this.homey.settings.set(SETTINGS.country, normaliseCountry(credentials.country));
    }
    const creds = this.credentials();
    if (!creds) {
      this.set(AuthState.Fresh);
      return this.status();
    }

    if (!this.eufy) this.build(creds);
    const eufy = this.eufy;
    if (!eufy) return this.status();
    this.set(AuthState.Pending);

    try {
      return this.apply(await eufy.login());
    } catch (err) {
      return this.failed(err);
    }
  }

  /** Answer a captcha challenge. */
  async solveCaptcha(answer: string): Promise<AuthStatus> {
    if (!this.eufy) return this.status();
    try {
      return this.apply(await this.eufy.solveCaptcha(answer));
    } catch (err) {
      return this.failed(err);
    }
  }

  /** Submit a 2FA code. */
  async submitCode(code: string): Promise<AuthStatus> {
    if (!this.eufy) return this.status();
    try {
      return this.apply(await this.eufy.submitVerifyCode(code));
    } catch (err) {
      return this.failed(err);
    }
  }

  /**
   * Construct the SDK client.
   *
   * `openudid` is the load-bearing option: without an explicit one the SDK derives it from the e-mail,
   * so this app and the phone app would present the same device identity and each login would displace
   * the other. See lib/identity.js.
   */
  private build(creds: Credentials): void {
    this.eufy = this.createClient({
      email: creds.email,
      password: creds.password,
      countryCode: creds.country,
      openudid: openudid(this.homey.settings),
      store: this.sessionPath ? new FileSessionStore(this.sessionPath) : undefined,
      ...this.app.clientOptions(),
    });

    // A kicked or expired session is not an error the user must act on — retry it quietly and only
    // surface a challenge if the cloud actually demands one.
    this.eufy.on('sessionExpired', (err: Error) => {
      this.app.log('[session] expired, re-authenticating', err?.message);
      this.set(AuthState.Reauth);
      this.retry();
    });

    this.eufy.on('error', (err: Error) => this.app.error('[sdk]', err?.message ?? err));
  }

  private apply(result: LoginResult | undefined): AuthStatus {
    // Compare against the SDK's own constants rather than string literals — the SDK asks callers to,
    // and a renamed discriminant then fails loudly at import instead of silently matching nothing.
    switch (result?.status) {
      case LoginStatus.Captcha:
        this.set(AuthState.Captcha, { image: result.image, retry: result.retry });
        break;
      case LoginStatus.TwoFactor:
        this.set(AuthState.TwoFactor, { method: result.method });
        break;
      case LoginStatus.Ok:
        this.failures = 0;
        this.set(AuthState.Ok);
        break;
      default:
        // An unrecognised status is not a success. Treating it as one would present a broken client
        // as a working one; surfacing it keeps the failure visible.
        const unexpected = (result as { status?: unknown } | undefined)?.status;
        this.app.error('[session] unrecognised login status', unexpected);
        this.set(AuthState.Fresh, { error: `Unexpected login status: ${String(unexpected)}` });
        break;
    }
    return this.status();
  }

  private failed(err: unknown): AuthStatus {
    const message = err instanceof Error ? err.message : String(err);
    this.app.error('[session] login failed', message);
    this.failures += 1;
    this.set(AuthState.Fresh, { error: message });
    return this.status();
  }

  /** Re-drive a login after a backoff. Never loops tightly: failed logins provoke captcha cooldowns. */
  private retry(): void {
    const delay = BACKOFF_MS[Math.min(this.failures, BACKOFF_MS.length - 1)] ?? BACKOFF_MS[0];
    this.homey.setTimeout(() => {
      this.login().catch((err: unknown) => this.app.error('[session] retry failed', err));
    }, delay);
  }

  async destroy(): Promise<void> {
    try {
      await this.eufy?.disconnect();
    } catch (err) {
      this.app.error('[session] disconnect failed', err);
    }
    this.listeners.clear();
    this.eufy = undefined;
  }
}
