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

import { EufyMega, FileFcmStore, FileSessionStore, LoginStatus } from '@mega-yfue/eufy-sdk';
import { openudid } from './identity.js';
import { RepeatFilter } from './log-repeat.js';
import { createHash } from 'node:crypto';
import { normaliseCountry } from './region.js';

import type {
  EufyMega as EufyMegaClient,
  LoginResult,
  PersistedPush,
  PersistedSession,
  SessionExpiredError,
  SessionStore,
} from '@mega-yfue/eufy-sdk';
import type { SettingsStore } from './identity.js';
import { repeatRtspStart } from './rtsp-start.js';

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
  /** Whether that attempt got no answer from eufy at all — see {@link isUnreachable}. */
  unreachable?: boolean;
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
const SETTINGS = {
  email: 'email',
  password: 'password',
  country: 'country',
  bound: 'credentialDigest',
  session: 'eufySession',
  push: 'eufyPush',
};

/**
 * One SDK record kept under one key of Homey's settings store.
 *
 * The settings store is the persistence every platform this app runs on has — Homey Cloud has no
 * `/userdata` — and it survives restarts and app updates. It satisfies both the SDK's
 * `SessionStore` and its `FcmStore`, which share the same synchronous load / save / clear shape. A
 * cleared record is stored as `null`, which loads as no record.
 */
class SettingsRecord<T extends object> implements SessionStore<T> {
  constructor(
    private readonly settings: SettingsStore,
    private readonly key: string,
  ) {}

  load(): T | null {
    const value = this.settings.get(this.key);
    return typeof value === 'object' && value !== null ? (value as T) : null;
  }

  save(record: T): void {
    this.settings.set(this.key, record);
  }

  clear(): void {
    this.settings.set(this.key, null);
  }
}

/** Backoff after a failed login. The cloud answers rapid retries with a captcha or a cooldown. */
const BACKOFF_MS = [5_000, 15_000, 60_000, 300_000] as const;

/**
 * How long a session must last for the next rejection to count as the first one again.
 *
 * Mirrors the SDK's own stability window. A token that served calls for ten minutes was not being
 * displaced, so the rejection that ends it starts the ladder over rather than inheriting a wait from a
 * run of rejections hours ago.
 */
const SESSION_STABLE_MS = 10 * 60_000;

/**
 * How long to wait before re-establishing a session the cloud rejected.
 *
 * `expiries` is how many rejections have arrived in a row, the first being 1. `retryAfterMs` is the wait
 * the SDK put on the rejection: the remainder of its own hold-off on replacing a token, which grows with
 * every session spent — this app's logins included, so a loop here cannot outrun it.
 *
 * The longer of the two wins, because each covers what the other cannot. The ladder alone would answer a
 * session being displaced by another client with a login every five seconds, which is what makes the
 * cloud start demanding captchas. The SDK's number alone is zero for the first rejection of a token that
 * had been working — an ordinary expiry, and the case worth retrying quickly.
 *
 * Pure, and exported, because it is the whole rate at which this app signs in and is worth testing
 * without a cloud to sign in to.
 */
export function reauthDelayMs(expiries: number, retryAfterMs = 0): number {
  const step = Math.min(Math.max(expiries, 1), BACKOFF_MS.length) - 1;
  return Math.max(BACKOFF_MS[step] ?? BACKOFF_MS[0], retryAfterMs);
}

/**
 * An SDK error as one log line: its message, then the message of each error it wraps.
 *
 * The cause carries what the message alone does not — a native module that will not load is reported
 * generically, while its cause names the exact platform build the loader looked for. An error with an
 * empty message contributes its code: a connection refused on every address of a host is one of those.
 */
export function withCause(err: unknown): string {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  for (let e: unknown = err; e !== undefined && e !== null && !seen.has(e); e = (e as { cause?: unknown }).cause) {
    seen.add(e);
    parts.push(e instanceof Error ? e.message || (e as { code?: string }).code || e.name : String(e));
    if (typeof e !== 'object') break;
  }
  return parts.join(' — caused by: ');
}

/**
 * Whether a request died on the network rather than being answered: `fetch` rejects with a `TypeError`
 * reading "fetch failed" when it cannot connect, and with a `TimeoutError` when its deadline passes.
 */
export function isUnreachable(err: unknown): boolean {
  return err instanceof Error && (err.name === 'TimeoutError' || (err.name === 'TypeError' && err.message === 'fetch failed'));
}

/**
 * The files this app persisted the token and the push registration to before they moved into the
 * settings store. Homey Pro has them; Homey Cloud never did.
 *
 * TODO: remove with {@link adoptLegacyFiles} in the release after the one that ships the move.
 */
export interface LegacyFiles {
  session: string;
  push: string;
}

/**
 * Move a record left in a legacy file into the settings store, once, so an update does not cost a
 * Homey Pro install its token and push registration.
 *
 * A record already in the settings store wins and the file is only deleted. A missing or unreadable
 * file moves nothing and logs nothing; every file that held a record logs what happened to it.
 *
 * TODO: remove, with {@link LegacyFiles} and the `legacyFiles` option, in the release after the one
 * that ships the move.
 */
function adoptLegacyFiles(
  files: LegacyFiles,
  session: SessionStore<PersistedSession>,
  push: SessionStore<PersistedPush>,
  log: (message: string) => void,
): void {
  const moves = [
    ['session', files.session, adopt(new FileSessionStore<PersistedSession>(files.session), session)],
    ['push registration', files.push, adopt(new FileFcmStore(files.push), push)],
  ] as const;
  for (const [what, path, outcome] of moves) {
    if (outcome === 'moved') log(`[session] migrated the ${what} from ${path} into settings; file deleted`);
    if (outcome === 'discarded') log(`[session] settings already hold the ${what}; deleted the stale ${path}`);
  }
}

/**
 * Move one record from `file` into `settings` unless `settings` already holds one, then delete the file.
 *
 * Answers `moved` when the record went into settings, `discarded` when settings already held one, and
 * `undefined` when the file held nothing.
 *
 * TODO: remove with {@link adoptLegacyFiles}.
 */
function adopt<T>(file: SessionStore<T>, settings: SessionStore<T>): 'moved' | 'discarded' | undefined {
  const record = file.load();
  if (!record) return undefined;
  const outcome = settings.load() ? 'discarded' : 'moved';
  if (outcome === 'moved') settings.save(record);
  file.clear();
  return outcome;
}

export class Session {
  private readonly app: SessionHost;
  private readonly homey: SessionHost['homey'];
  /** Where the SDK persists its token, so a restart reuses it instead of logging in again. */
  private readonly sessionStore: SettingsRecord<PersistedSession>;
  /**
   * Where the SDK persists its push registration — the FCM token and the ids of pushes already seen.
   * Without it every client registers a fresh token with Google on start, which is several network
   * round-trips a transient outage can fail, and redelivered pushes are not recognised as seen.
   */
  private readonly pushStore: SettingsRecord<PersistedPush>;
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
  /** Rejections in a row, and when the last one arrived — see {@link reauthDelayMs}. */
  private expiries = 0;
  private lastExpiryAt = 0;
  /** Whether a re-authentication is already waiting on its timer. */
  private retryPending = false;
  private readonly listeners = new Set<(status: AuthStatus) => void>();

  /**
   * @param opts.app the Homey App, for settings, timers and logging; the token and the push
   *   registration persist in its settings store
   * @param opts.legacyFiles files to move a persisted record out of — see {@link adoptLegacyFiles}
   * @param opts.createClient injectable client factory, for tests
   */
  constructor({
    app,
    legacyFiles,
    createClient,
  }: {
    app: SessionHost;
    legacyFiles?: LegacyFiles;
    createClient?: ClientFactory;
  }) {
    this.app = app;
    this.homey = app.homey;
    this.sessionStore = new SettingsRecord(app.homey.settings, SETTINGS.session);
    this.pushStore = new SettingsRecord(app.homey.settings, SETTINGS.push);
    if (legacyFiles) adoptLegacyFiles(legacyFiles, this.sessionStore, this.pushStore, (m) => this.app.log(m));
    this.createClient =
      createClient ??
      ((options) => {
        const client = new EufyMega(options as never);
        repeatRtspStart(client, (m) => this.app.log(m));
        return client as EufyMegaClient;
      });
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

  /**
   * Who this app is signed in as, WITHOUT the password.
   *
   * Beside {@link credentials} rather than folded into it, because the two have different blast
   * radii: `credentials()` hands out the password, so it exists for the sign-in path alone, while
   * this is what the rest of the app may show a user. A device puts it on its settings page — see
   * `publishIdentity` in lib/device-base.ts — and every account-scoped oddity (a device that
   * disappeared, a second household, a shared home) is answered by knowing which account a device
   * came from.
   *
   * `undefined` when the app has never been configured, the same as `credentials()`.
   */
  account(): { email: string; country: string } | undefined {
    const creds = this.credentials();
    return creds && { email: creds.email, country: creds.country };
  }

  /**
   * What a second client in another process signs in with (lib/stream-worker.ts): the same account,
   * the same device identity and the session this one holds, so the two share it instead of each
   * displacing the other.
   */
  workerInit(): { options: Record<string, unknown>; session: object | null } | undefined {
    const creds = this.credentials();
    if (!creds) return undefined;
    return {
      options: { email: creds.email, password: creds.password, countryCode: creds.country, openudid: openudid(this.homey.settings) },
      session: this.sessionStore.load(),
    };
  }

  /** The key the shared session is saved under, for whoever must hear it change. */
  static readonly SESSION_KEY = SETTINGS.session;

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
   *
   * A login with stored credentials that THROWS is tried again on the re-auth ladder: nobody is
   * watching that one, and a Homey that boots before its router otherwise stays signed out until the
   * app is restarted. One from a pair view is not — the person is there to read the error.
   */
  async login(credentials?: Partial<Credentials>): Promise<AuthStatus> {
    const previous = credentials && this.credentials();
    if (!previous) return this.attempt(credentials);

    // A sign-in that FAILS must not cost the one that was working: `attempt` stores what was typed and
    // `bindTo` drops the token held for anything else, so a mistyped password in Repair took every
    // device offline. Put the settings back and sign the previous account in again from its token.
    const before = Object.values(SETTINGS).map((key) => [key, this.homey.settings.get(key)] as const);
    const status = await this.attempt(credentials);
    if (status.state === AuthState.Fresh) {
      for (const [key, value] of before) this.homey.settings.set(key, value ?? null);
      this.attempt().catch((err: unknown) => this.app.error('[session] could not restore the previous sign-in', err));
    }
    return status;
  }

  /** {@link login}, without the safety net around credentials that replace working ones. */
  private async attempt(credentials?: Partial<Credentials>): Promise<AuthStatus> {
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

    await this.bindTo(creds);
    const eufy = this.eufy;
    if (!eufy) return this.status();
    this.set(AuthState.Pending);

    try {
      return this.apply(await eufy.login());
    } catch (err) {
      const status = this.failed(err);
      if (!credentials) this.retry(reauthDelayMs(this.failures, (err as { retryAfterMs?: number } | undefined)?.retryAfterMs ?? 0));
      return status;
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
   * A digest of the credentials a client is bound to.
   *
   * Hashed rather than kept: only CHANGE has to be detectable, and the password is already held in
   * one place too many without a second plaintext copy to compare against. The digest itself is not a
   * secret, which is what lets it be persisted.
   */
  private static fingerprint(creds: Credentials): string {
    return createHash('sha256').update(`${creds.email}\u0000${creds.password}\u0000${creds.country}`).digest('hex');
  }

  /**
   * Make sure the live client is the one these credentials describe, building or replacing it.
   *
   * **The SDK client captures e-mail, password and country at construction and never re-reads them.**
   * Before this, `login()` built one only when there was none — so typing a different account into the
   * pair view updated the settings, skipped the build, and signed in with whatever the client already
   * held. The cloud answered "Email address or password incorrect", which is true of the credentials
   * it was sent and says nothing about the ones that were typed. It could not recover without an app
   * restart, and the country had the same fault: choosing one never reached a client already built.
   *
   * The persisted session goes with it. It holds a token for the OLD account, and the SDK restores one
   * in preference to logging in — so leaving it would answer a sign-in as a different account than the
   * one asked for, which is worse than failing. The digest is persisted rather than kept in memory for
   * the same reason: settings survive a restart and a field does not, and a restart between changing
   * the credentials and using them would otherwise restore the wrong account silently.
   *
   * The push registration goes too: the previous account's cloud still pushes that account's events to
   * its token, and a fresh token registered to the new account carries only the new account's.
   */
  private async bindTo(creds: Credentials): Promise<void> {
    const wanted = Session.fingerprint(creds);
    if (this.homey.settings.get(SETTINGS.bound) !== wanted) {
      if (this.sessionStore.load()) {
        this.app.log('[session] credentials changed — dropping the session held for the previous one');
      }
      this.sessionStore.clear();
      this.pushStore.clear();
      this.homey.settings.set(SETTINGS.bound, wanted);
    }
    if (this.eufy && this.builtWith === wanted) return;

    if (this.eufy) {
      try {
        await this.eufy.disconnect();
      } catch (err) {
        this.app.error('[session] could not close the previous client', err);
      }
      this.eufy = undefined;
    }
    this.build(creds);
    this.builtWith = wanted;
  }

  /** The digest the live client was built against. See {@link bindTo}. */
  private builtWith?: string;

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
      store: this.sessionStore,
      pushStore: this.pushStore,
      ...this.app.clientOptions(),
    });

    this.eufy.on('sessionExpired', (err) => this.expired(err));

    this.eufy.on('error', (err: Error) => this.app.error('[sdk]', withCause(err)));

    // Whether the realtime channels are actually UP, which nothing else in the log says. The SDK
    // retries a dropped broker connection forever and warns on every attempt; what those warnings
    // cannot distinguish is a connection that never establishes from one that establishes and is
    // dropped seconds later, over and over. The two mean opposite things — the second says the
    // broker is ending a session it accepted, which is what another client connecting under the same
    // account credential does — and only a "connected" line tells them apart. Collapsed like the
    // SDK's own lines (lib/log-repeat.ts), so a flapping channel reads as two lines with counts.
    this.eufy.on('connect', () => this.noteRealtime('[realtime] broker connected'));
    this.eufy.on('disconnect', (reason?: unknown) =>
      this.noteRealtime(`[realtime] broker connection dropped${reason === undefined ? '' : ` (${String(reason)})`}`),
    );
  }

  /** Collapses the realtime lifecycle lines — one filter per client, as the client is per login. */
  private readonly realtimeLines = new RepeatFilter();

  private noteRealtime(line: string): void {
    const admitted = this.realtimeLines.admit(line);
    if (admitted !== undefined) this.app.log(admitted);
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
    this.app.error('[session] login failed', withCause(err));
    this.failures += 1;
    this.set(AuthState.Fresh, { error: message, ...(isUnreachable(err) && { unreachable: true }) });
    return this.status();
  }

  /**
   * A session the cloud rejected: re-established quietly, at the rate the rejection asks for.
   *
   * Not an error the user must act on — the credentials are held, so a challenge is surfaced only if the
   * cloud demands one. What it must not be is fast. Every call in flight on a dead token is rejected, and
   * the SDK reports each, so a device-list refresh raises the same rejection several times over; a
   * rejection arriving while a re-authentication is already waiting is therefore that same one reaching
   * this again, and it neither counts against the ladder nor gets a timer of its own.
   */
  private expired(err: SessionExpiredError): void {
    if (this.retryPending) return;
    const delay = reauthDelayMs(this.noteExpiry(), err?.retryAfterMs ?? 0);
    this.app.log(
      err?.contended
        ? `[session] the cloud signed this session out — another client is signed in on this eufy account; ` +
            `re-authenticating in ${Math.round(delay / 1000)}s (${err.message})`
        : `[session] expired, re-authenticating in ${Math.round(delay / 1000)}s (${err?.message})`,
    );
    this.set(AuthState.Reauth);
    this.retry(delay);
  }

  /**
   * Take a session rejection nobody awaited, answering whether it was one.
   *
   * The SDK's read-through cache refreshes a device in the background — a read of a stale property
   * fires it and does not wait — and that refresh does not route its failure through `sessionExpired`:
   * it rejects a promise nothing holds. On a dead token that is a `SessionExpiredError` as an unhandled
   * rejection, which Homey treats as a crash, and the reported stack is the SDK's own
   * (`_Device.refresh [as refresher]`). So the app catches it at the process and hands it here, where it
   * joins the same ladder the event feeds — a burst of these is still one re-authentication.
   *
   * Recognised by name rather than `instanceof`: the class is the SDK's, and this must hold however the
   * SDK's copy is loaded. Anything else answers false, for the caller to treat as the crash it is.
   */
  strayRejection(reason: unknown): boolean {
    if (!(reason instanceof Error) || reason.name !== 'SessionExpiredError') return false;
    // Only a signed-in session has a token to lose. A rejection from a client already being replaced
    // is that replacement's business, not a new expiry.
    if (this.state === AuthState.Ok) this.expired(reason as SessionExpiredError);
    return true;
  }

  /**
   * Count this rejection, answering how many have arrived in a row.
   *
   * A session that lasted {@link SESSION_STABLE_MS} was working, so the rejection that ends it is a first
   * one however many preceded it.
   */
  private noteExpiry(): number {
    const now = Date.now();
    this.expiries = now - this.lastExpiryAt > SESSION_STABLE_MS ? 1 : this.expiries + 1;
    this.lastExpiryAt = now;
    return this.expiries;
  }

  /**
   * Re-drive a login after `delay`. Never loops tightly: rapid logins provoke captcha cooldowns.
   *
   * Dropped if the state has moved by then: someone signing in from a pair view in the meantime has
   * either succeeded or is looking at a challenge a second login would replace.
   */
  private retry(delay: number): void {
    if (this.retryPending) return;
    this.retryPending = true;
    const state = this.state;
    this.homey.setTimeout(() => {
      this.retryPending = false;
      if (this.state !== state) return;
      this.attempt().catch((err: unknown) => this.app.error('[session] retry failed', err));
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
    this.builtWith = undefined;
    this.retryPending = false;
  }
}
