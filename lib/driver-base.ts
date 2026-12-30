/**
 * The base every eufy Homey driver extends.
 *
 * A driver contributes one thing: which SDK devices belong in its tile (`accepts`). Pairing, login
 * and the device list are identical across every driver and live here.
 *
 * Pairing uses Homey's own view templates — `login_credentials`, `loading`, `pincode`,
 * `list_devices`, `add_devices`, `done` — rather than hand-written HTML. Only the captcha has no
 * template, so it is the one custom view.
 *
 * The flow is a router, not a straight line, because a sign-in can demand a captcha, a 2FA code,
 * both, or neither:
 *
 *   welcome ──► country ──► login_credentials ──► loading ──┬──► captcha ──┐
 *                                                    ▲       ├──► pincode ──┤
 *                                                    └───────┴──────────────┘
 *                                                            └──► list_devices ──► add_devices  (pair)
 *                                                            └──► done                        (repair)
 *
 * `loading` decides where to go, from the session's state. The captcha view returns to it; the pincode
 * template moves to the view after it (`list_devices` / `done`), which goes through the same decision
 * while the sign-in is unfinished.
 *
 * `welcome` is the exception at the front: it is shown only to someone migrating from one of the old
 * eufy apps, and skipped for everyone else — see `lib/legacy-apps.ts`. Repair never shows it.
 */

import Homey from 'homey';
import type { Device as EufyDevice, DeviceManifest } from '@mega-yfue/eufy-sdk';
import { AuthState, nextPairView, type AuthStatus } from './session.js';
import {
  VALUE_ARG,
  clientActionsFor,
  clientConditionsFor,
  offeredActions,
  toggleCapabilitiesForTile,
  valueCapabilitiesForTile,
  type AutocompleteSource,
  type OfferedAction,
  type ValueCard,
} from './flow.js';
import { capabilitiesFor, offersGuardMode } from './capability-map.js';
import { writeUnprefixed, type Logger } from './log.js';
import { fetchRegions, normaliseCountry } from './region.js';
import { modelIconPath } from './model-icon.js';
import { withTimeout } from './with-timeout.js';
import { pairedSerials } from './paired.js';
import type { LegacyAppStatus } from './legacy-apps.js';
import type { Tile } from './routing.js';
import { ownsItsSession } from './station-liveness.js';
import type { EufyDeviceBase } from './device-base.js';
import { chosenValue } from './value-domain.js';
import { isCloud } from './platform.js';
import type { EufyApp } from '../app.js';

/**
 * The pair session, taken from Homey's own `Driver.onPair` signature.
 *
 * Its type ships as a declaration file with no runtime module behind it, so it cannot be imported by
 * path; deriving it from the method that receives it keeps the binding to Homey's own definition.
 */
type PairSession = Parameters<Homey.Driver['onPair']>[0];

/**
 * A device offered in the pairing list.
 *
 * `icon` is the only chance to give a device a picture of its own: Homey draws a paired device with
 * its DRIVER's icon unless the entry that created it named one, and it reads the path once, at add
 * time. Two tiers answer it — this model's own artwork where the app has it, and the tile's
 * capability-derived glyph where it does not.
 */
export interface PairListEntry {
  name: string;
  data: { sn: string };
  store: { model: string | null; modelName: string; codec: string };
  /**
   * What this unit actually exposes, so the device is BORN with it.
   *
   * Homey creates a paired device with whatever its driver declares — an empty list here, because
   * nine tiles cannot share one — and everything else is installed afterwards by the reconcile in
   * `connect()`. Naming the set on the entry instead means a new device's first tile is already the
   * right one, rather than a bare one that fills in while its owner watches.
   *
   * Not a second source of truth: it is `capabilitiesFor` on the same manifest the reconcile reads,
   * so the first reconcile after pairing agrees with it. Evidence that arrives later still widens the
   * set the way it always did — this decides where the device STARTS, not what it can become.
   */
  capabilities: string[];
  /** Omitted when no artwork and no glyph resolved, which leaves Homey drawing the driver's own. */
  icon?: string;
}

/**
 * The value a raw-argument card passes to the SDK method.
 *
 * An autocomplete hands the run listener the WHOLE selected row (`{ id, name, … }`), so its `id` is
 * the value the method takes; a plain raw field hands back the value itself.
 */
function rawArgValue(action: OfferedAction, values: Record<string, unknown>): unknown {
  const raw = action.rawArg ? values[action.rawArg] : undefined;
  if (!action.autocomplete) return raw;
  return raw && typeof raw === 'object' ? (raw as { id?: unknown }).id : raw;
}

/**
 * How long the pair flow waits to learn whether an older eufy app is installed.
 *
 * The greeting this decides is a courtesy, and the check behind it reaches the network — so the budget
 * is the greeting's worth, not the probe's. Short enough that a person cannot notice it on the way past,
 * and a timeout means no greeting rather than no pairing.
 */
const MIGRATION_CHECK_TIMEOUT_MS = 2500;

export class EufyDriverBase extends Homey.Driver {
  /** The app, typed — `this.homey.app` is `unknown` to the Homey types. */
  protected get eufyApp(): EufyApp {
    return this.homey.app as unknown as EufyApp;
  }

  /**
   * Log as this driver's TILE, and as nothing else.
   *
   * `SimpleClass` prefixes a driver's lines with `[ManagerDrivers] [Driver:<tile>]`, which names the
   * manager that happens to own every driver in every app before it names the one thing that differs
   * between two of these lines. The tile alone says as much, in a fifth of the width — and it is the
   * name the reader already knows, because it is the one on the pairing card. See lib/log.ts.
   */
  override log(...args: unknown[]): void {
    writeUnprefixed('log', this.homey.app, this.prefixed, this.labelled(args));
  }

  override error(...args: unknown[]): void {
    writeUnprefixed('error', this.homey.app, this.prefixed, this.labelled(args));
  }

  /** `SimpleClass`'s own logger, chain and all — what a line falls back to before the app is there. */
  private get prefixed(): Logger {
    return { log: (...args) => super.log(...args), error: (...args) => super.error(...args) };
  }

  /** `args` with the driver's tile in front, or unchanged when there is no id to be had. */
  private labelled(args: unknown[]): unknown[] {
    try {
      return this.id ? [`[${this.id}]`, ...args] : args;
    } catch {
      return args;
    }
  }

  /**
   * Whether a resolved SDK device belongs in this driver's tile.
   *
   * @param _manifest the result of `device.describe()`
   * @param _dev the SDK `Device`, for `has(capability)` tests
   */
  accepts(_manifest: DeviceManifest, _dev: EufyDevice): boolean {
    throw new Error(`${this.constructor.name} must implement accepts()`);
  }

  /**
   * Bind this tile's Flow action cards to the SDK methods they stand for.
   *
   * Here rather than in the app because the cards are generated per tile from the same table
   * (`offeredActions`), so the driver that declares a card is the one that can bind it without a
   * second list to keep in step. A card missing from the compose file means the generator has not
   * been re-run; that is a build problem, and it is logged rather than thrown so one stale card
   * cannot stop the driver — and with it every device in the tile — from starting.
   */
  override async onInit(): Promise<void> {
    const tile = this.id as Tile;
    const bind = (id: string, run: (device: EufyDeviceBase, values: Record<string, unknown>) => Promise<void>): void => {
      try {
        this.homey.flow
          .getActionCard(id)
          .registerRunListener(async ({ device, ...values }: { device: EufyDeviceBase }) => run(device, values));
      } catch (err) {
        this.error(`no flow card "${id}" — run \`npm run gen:flow\``, err);
      }
    };

    for (const action of offeredActions(tile)) {
      // A raw-value card (a light effect, a cleaning scene) whose value comes from an autocomplete needs
      // the live list wired to its argument, so the user picks by name rather than typing an opaque id.
      if (action.autocomplete && action.rawArg) {
        for (const arg of action.rawArgs ?? [action.rawArg]) this.bindAutocomplete(action.id, arg, action.autocomplete);
      }
      bind(action.id, (device, values) =>
        // A room clean hands every picked row over whole, because each carries the map its room is on; a
        // catalog action (a light effect, a cleaning scene) passes its one unpublished value straight to
        // the SDK method; a stepped action (pan/tilt) repeats its one-step method by the `steps` count.
        action.call
          ? device.runArguments(action, values)
          : action.autocomplete === 'vacuumRooms'
          ? device.cleanRooms(action.capability, action.method, (action.rawArgs ?? []).map((arg) => values[arg]))
          : action.rawArg
            ? device.runRawArg(action.capability, action.method, rawArgValue(action, values))
            : device.runAction(action.capability, action.method, values, action.repeat ? Number(values[action.repeat]) : 1),
      );
    }
    // Operations that are not capabilities — see `CLIENT_ACTIONS`.
    for (const action of clientActionsFor(tile)) bind(action.id, (device) => device.runClientAction(action.method));

    // And the questions that read no capability — see `CLIENT_CONDITIONS`. The card's own arguments
    // reach the device untouched; what each means is the device's to know, as it is for an action.
    for (const condition of clientConditionsFor(tile)) {
      try {
        this.homey.flow
          .getConditionCard(condition.id)
          .registerRunListener(async ({ device, ...values }: { device: EufyDeviceBase }) =>
            device.runClientCondition(condition.question, values),
          );
      } catch (err) {
        this.error(`no flow condition "${condition.id}" — run \`npm run gen:flow\``, err);
      }
    }

    // Writable-boolean capabilities: a SET action and an IS condition each, so every toggle — the six
    // shown as tile buttons and the settings hidden from the tile alike — is reachable from a Flow.
    // The action rides the capability's own write listener (via `triggerCapabilityListener`), so there
    // is no second code path to the device; the condition reads the value back.
    for (const toggle of toggleCapabilitiesForTile(tile)) {
      // Only where the device can be TOLD. A boolean it merely reports has a condition and no action,
      // so there is no card to bind and binding one would answer a card that does not exist.
      if (toggle.actionId) {
        bind(toggle.actionId, (device, values) => device.setToggle(toggle.capabilityId, values.state === 'on'));
      }
      try {
        this.homey.flow
          .getConditionCard(toggle.conditionId)
          .registerRunListener(async ({ device }: { device: EufyDeviceBase }) => device.isToggleOn(toggle.capabilityId));
      } catch (err) {
        this.error(`no flow condition "${toggle.conditionId}" — run \`npm run gen:flow\``, err);
      }
    }

    // Value capabilities: a SET action for a writable one, and — where the value has a named domain —
    // an IS condition and a BECAME trigger. All three ride the capability itself, exactly as the toggle
    // cards do: the action writes it (running the listener the device already registered), the
    // condition reads it back, and the trigger is fired by the device when the value moves.
    for (const value of valueCapabilitiesForTile(tile)) {
      if (value.actionId) {
        // A value whose accepted set is a per-unit fact carries an autocomplete instead of a dropdown,
        // filled from the device the card is pointed at — the only argument Homey offers that can
        // differ between two devices of the same tile. See `DEVICE_DOMAINS` in lib/capability-map.
        if (value.deviceValues) {
          try {
            this.bindValueChoices(this.homey.flow.getActionCard(value.actionId), value);
          } catch (err) {
            this.error(`no flow card "${value.actionId}" for autocomplete — run \`npm run gen:flow\``, err);
          }
        }
        bind(value.actionId, (device, values) => device.setValue(value, values[VALUE_ARG]));
      }
      if (value.conditionId) {
        try {
          const card = this.homey.flow.getConditionCard(value.conditionId);
          if (value.deviceValues) this.bindValueChoices(card, value);
          card.registerRunListener(async ({ device, ...args }: { device: EufyDeviceBase }) => {
            const wanted = chosenValue((args as Record<string, unknown>)[VALUE_ARG]);
            // A domain is asked about by equality, a number by threshold — which is what the card
            // says in each case. Branching on the same `values` the generator branched on keeps the
            // question the listener answers and the question the card asks as one decision.
            return value.values?.length
              ? device.valueIs(value.capabilityId, wanted)
              : device.valueExceeds(value.capabilityId, Number(wanted) / (value.per ?? 1));
          });
        } catch (err) {
          this.error(`no flow condition "${value.conditionId}" — run \`npm run gen:flow\``, err);
        }
      }
      // A trigger that takes an argument needs a listener to decide whether THIS firing matches what
      // the card was set to; the device fires it with the new value as the state.
      if (value.triggerId) {
        try {
          const card = this.homey.flow.getDeviceTriggerCard(value.triggerId);
          if (value.deviceValues) this.bindValueChoices(card, value);
          // `chosenValue`: an autocomplete argument is the whole chosen row, a dropdown the bare id.
          card.registerRunListener(async (args: Record<string, unknown>, state: Record<string, unknown>) =>
            String(chosenValue(args[VALUE_ARG]) ?? '') === String(state[VALUE_ARG] ?? ''),
          );
        } catch (err) {
          this.error(`no flow trigger "${value.triggerId}" — run \`npm run gen:flow\``, err);
        }
      }
    }
  }

  /**
   * Fill a card's autocomplete argument from a live catalog, so the user picks an entry by name.
   *
   * Separate from the run listener because Homey wires an autocomplete through its own
   * `registerArgumentAutocompleteListener`, keyed by the argument name. A missing card is a stale
   * compose file — logged, not thrown, so one bad card cannot stop the tile's other devices starting.
   */
  private bindAutocomplete(cardId: string, argName: string, source: AutocompleteSource): void {
    try {
      this.homey.flow
        .getActionCard(cardId)
        .registerArgumentAutocompleteListener(
          argName,
          // Two scopes. The light gallery is per ACCOUNT, so the app holds it and the card's device is
          // irrelevant; a robot's scenes and rooms and a doorbell's quick responses are the device's OWN,
          // asked of the device the card is pointed at. Homey hands that device in with the args, which
          // is the only reason a per-device catalog can be offered at all. A card with no device yet (or
          // a device that has not answered) offers nothing rather than failing the listener.
          async (query: string, args: { device?: EufyDeviceBase }) => {
            const q = String(query ?? '');
            if (source === 'lightEffects') return this.eufyApp.lightEffectChoices(q);
            if (source === 'ptzPresets') return (await args?.device?.presetChoices(q)) ?? [];
            if (source === 'passcodes') return (await args?.device?.passcodeChoices(q)) ?? [];
            if (source === 'attachedDevices') return (await args?.device?.attachedChoices(q)) ?? [];
            if (source === 'quickResponses') return (await args?.device?.quickResponseChoices(q)) ?? [];
            if (source === 'vacuumRooms') return (await args?.device?.roomChoices(q)) ?? [];
            return (await args?.device?.sceneChoices(q)) ?? [];
          },
        );
    } catch (err) {
      this.error(`no flow card "${cardId}" for autocomplete — run \`npm run gen:flow\``, err);
    }
  }

  /**
   * Fill a value card's option list from the DEVICE the card is pointed at.
   *
   * A robot's suction levels are the case: the scale is shared but which levels a given robot offers is
   * a per-SKU fact, so the set, condition and trigger cards all take an autocomplete and the rows come
   * off the device (`valueChoices`) rather than out of the manifest. Sibling of {@link bindAutocomplete},
   * which fills a RAW-value argument from a catalog; this one narrows a domain the card already has. The
   * caller has already looked the card up, so a stale compose file fails there, inside its own guard.
   */
  private bindValueChoices(card: Pick<Homey.FlowCardAction, 'registerArgumentAutocompleteListener'>, value: ValueCard): void {
    card.registerArgumentAutocompleteListener(
      VALUE_ARG,
      async (query: string, args: { device?: EufyDeviceBase }) =>
        (await args?.device?.valueChoices(value, String(query ?? ''))) ?? [],
    );
  }

  override async onPair(session: PairSession): Promise<void> {
    this.bind(session, 'pair');
  }

  /** Repair re-drives authentication only; the device itself is untouched. */
  override async onRepair(session: PairSession): Promise<void> {
    this.bind(session, 'repair');
  }

  private bind(session: PairSession, mode: 'pair' | 'repair'): void {
    const auth = this.eufyApp.session;

    // A dialog closed before its sign-in finished must not cost the account that was working.
    session.setHandler('disconnect', async () => auth.abandon());

    session.setHandler('showView', async (view: string) => {
      this.log(`[${mode}] view ${view} (${auth.state})`);
      try {
        // The greeting is for someone arriving from an old eufy app, and for nobody else. Three ways
        // to have nothing to say: this is a repair, this is the second device of a session that has
        // already signed in (so the greeting was either shown or was never owed), or neither old app
        // is on this Homey. `current()` answers from a cache the app warmed at startup; it falls back
        // to a bounded probe and never throws.
        if (view === 'welcome' && (mode === 'repair' || auth.state === AuthState.Ok || !(await this.migrating()))) {
          return session.showView('country');
        }
        // When PAIRING and already signed in, skip straight past the country and credentials views so
        // adding a second device costs no sign-in. REPAIR never skips: it is the re-authentication path
        // — the one place, now that the settings page holds no config, to change the account country or
        // sign in as a different account, which only works if those views are actually shown. An account
        // that listed nothing is not skipped either: with no device to repair, this is its only way back.
        if (mode === 'pair' && (view === 'country' || view === 'login_credentials') && auth.state === AuthState.Ok && !auth.accountEmpty) {
          return session.showView('loading');
        }
        // The pincode template moves to `list_devices` / `done` by itself, also when the code was answered
        // with another challenge.
        const unfinished = (view === 'list_devices' || view === 'done') && auth.state !== AuthState.Ok;
        if (view === 'loading' || unfinished) return session.showView(nextPairView(auth.state, mode));
      } catch (err) {
        this.error('[pair] showView', err);
      }
      return undefined;
    });

    // The welcome view PULLS the apps it names once it is listening, for the same reason the captcha
    // view pulls its image: a push races the view's own listener registration, a pull cannot.
    session.setHandler('legacy_apps', async () => this.legacyApps());

    /**
     * The country list, from eufy's own published region file.
     *
     * Fetched at pair time rather than baked in, so it cannot drift from what the vendor accepts.
     * `fetchRegions` falls back to a short built-in list rather than throwing — an empty dropdown
     * would leave the user with no way forward at all.
     */
    session.setHandler('country_options', async () => {
      const { countries, source } = await fetchRegions();
      if (source === 'fallback') this.log('[pair] eufy region list unavailable — using the built-in one');
      return { countries, selected: this.homey.settings.get('country') ?? null };
    });

    // Held, not stored: it reaches settings with the sign-in it belongs to, so a dialog closed after
    // this view cannot leave the next restart signing in against a region nobody confirmed.
    let country: string | undefined;
    session.setHandler('country', async (code: unknown) => {
      country = normaliseCountry(code);
      return true;
    });

    /**
     * The credentials template calls this with what the user typed.
     *
     * The handlers of the `login_credentials` and `pincode` templates must not call `showView`: on `true`
     * the template calls `Homey.nextView()`, which steps from whichever view is current when the answer
     * lands. A view pushed from here moves that starting point, and the step then skips the code field.
     *
     * Throwing shows the message on the credentials view and keeps the user there, which is the right
     * outcome for a bad password. Returning `true` navigates to `loading`, which is also correct for
     * a captcha or 2FA challenge — those are progress, not failure.
     *
     * A rejected credential carries the country with it, because the cloud's own wording for the two
     * is identical and actively misleading. The account's regional server is resolved from the
     * country BEFORE the password is sent, so an account looked for on the wrong server is answered
     * "Email address or password incorrect" — on a password that is right. Someone reading only the
     * vendor's message checks the password, which is the one thing that was never wrong.
     *
     * A sign-in eufy never answered says that instead: neither the password nor the country was checked.
     *
     * The country was chosen on the previous view and is handed over with the credentials — the
     * credentials template has no room for a third field, and the choice has to be made before the
     * sign-in rather than alongside it.
     */
    session.setHandler('login', async ({ username, password }: { username: string; password: string }) => {
      const status = await auth.login({ email: username, password, country });
      if (status.state === AuthState.Fresh) {
        if (status.unreachable) throw new Error(this.homey.__('error.eufy_unreachable'));
        throw new Error([status.error, this.homey.__('error.check_country')].filter(Boolean).join(' '));
      }
      return true;
    });

    // The captcha view PULLS its image when it is ready, rather than the driver pushing it on
    // showView. A push races the view's own listener registration; a pull cannot.
    session.setHandler('captcha_image', async () => auth.challenge?.image ?? null);

    // The session answers a failure as a status rather than throwing, and `Fresh` is the one that
    // routes back to the credentials view — so say why here, or the person lands there with no reason.
    const said = (status: AuthStatus): true => {
      if (status.state === AuthState.Fresh) {
        throw new Error(status.unreachable ? this.homey.__('error.eufy_unreachable') : status.error);
      }
      return true;
    };

    session.setHandler('captcha', async (answer: unknown) => said(await auth.solveCaptcha(String(answer ?? '').trim())));

    // The pincode template hands over an array of digits, one per box.
    session.setHandler('pincode', async (code: unknown) =>
      said(await auth.submitCode(Array.isArray(code) ? code.join('') : String(code ?? ''))),
    );

    session.setHandler('list_devices', async () => {
      // A code answered with a captcha passes through here: asking the cloud now would drop that challenge.
      if (auth.state !== AuthState.Ok) throw new Error(this.homey.__('error.not_signed_in'));
      return this.listDevices();
    });
  }

  /**
   * The old eufy apps still installed on this Homey, or none.
   *
   * Wrapped rather than called through the app directly so both callers — the skip decision and the
   * view's own pull — get the same never-throwing answer. A probe that fails is not a reason to fail
   * a pair session: the worst outcome of an empty list is a greeting nobody needed.
   */
  private async legacyApps(): Promise<LegacyAppStatus[]> {
    try {
      return await this.eufyApp.legacyApps.current();
    } catch (err) {
      this.error('[pair] could not look for the older eufy apps', err);
      return [];
    }
  }

  /** Whether this Homey still carries an app this one replaces, and so is owed a greeting. */
  private async migrating(): Promise<boolean> {
    // BOUNDED, because this sits on the path a pair session navigates through and the greeting it
    // decides is optional. `showView` cannot return until this does, and Homey serialises a session's
    // navigation on that handler — so an answer that never comes does not delay a greeting, it stops
    // the user reaching the next view at all, with nothing on screen to say why. A probe that has not
    // answered in this long is treated as "no older app", which is the same outcome as the common case.
    try {
      return await withTimeout(
        this.legacyApps().then((apps) => apps.length > 0),
        MIGRATION_CHECK_TIMEOUT_MS,
        () => new Error('the older-app check did not answer in time'),
        this.homey,
      );
    } catch (err) {
      this.log('[pair] skipping the migration greeting:', err instanceof Error ? err.message : String(err));
      return false;
    }
  }

  /**
   * Devices for this tile, excluding ones already paired ANYWHERE in this app.
   *
   * The exclusion is what the old app lacked, and it is the source of a steady trickle of
   * duplicate-device reports: without it every pair session re-offers everything you already have.
   *
   * App-wide rather than per-driver, which is the half the catch-all broke. Homey gives a pair
   * session no way to add a device to a driver other than its own — `ManagerDrivers` offers
   * `getDriver` and `getDrivers` and nothing that creates one, and a pairing entry has no field
   * naming a driver — so a camera can genuinely exist under Cameras AND under All eufy devices, as
   * two Homey devices on one serial, each with its own Flows. Asking only `this.getDevices()` made
   * that the default outcome: whichever tile you opened second still offered what the first had
   * taken.
   *
   * So the serial is the identity, and it is looked up across every driver the app ships. A device
   * already paired is not offered again, whichever tile it landed in and whichever tile is asking.
   */
  async listDevices(): Promise<PairListEntry[]> {
    const eufy = this.eufyApp.client;
    if (!eufy) throw new Error(this.homey.__('error.not_signed_in'));

    const paired = pairedSerials(Object.values(this.homey.drivers.getDrivers()), (id, err) =>
      this.error(`could not read the devices of "${id}"`, err),
    );
    const records = await eufy.getDevices();
    const { session } = this.eufyApp;
    session.accountEmpty = records.length === 0;
    this.log(`[pair] eufy listed ${records.length} device(s), country ${session.account()?.country}`);
    if (session.accountEmpty) throw new Error(this.homey.__('error.no_devices'));
    const out: PairListEntry[] = [];

    for (const record of records) {
      const sn = record.sn ?? (record as { device_sn?: string }).device_sn;
      if (!sn || paired.has(sn)) continue;
      try {
        const dev = await eufy.getDevice(sn);
        const manifest = dev.describe();
        if (!this.accepts(manifest, dev)) continue;
        // TWO tiers: a drawing of this actual model, or nothing — and an entry with no `icon` is how
        // Homey is asked for the driver's own `icon.svg`, so the second tier is an omitted field
        // rather than a path.
        //
        // There used to be a capability-derived tier between them, and it was wrong in the way a
        // plausible guess is wrong: it read a unit's capabilities and picked a glyph for the shape they
        // suggested, so a T8113 — which has its own artwork — could be drawn as a spotlight because it
        // reports `light`. A picture that is nearly right about a device is worse than the driver's
        // own, which is honestly generic; and where this app does know the model, the model's drawing
        // is already the better answer. So the middle tier is gone rather than corrected.
        //
        // Asked about the SERIAL when the manifest has no model. `device_model` is what the SDK passes
        // through, and a record that carries it empty leaves `model` undefined — at which point the
        // device would be drawn generically even though the artwork for it is sitting in the bundle.
        // A eufy serial BEGINS with the model code, and `artworkFor` already resolves one to the model
        // it names (that is why it does), so the serial answers the same question when the model
        // cannot. Nothing is invented: an identifier that matches no artwork still answers no path.
        const icon = modelIconPath(manifest.model, this.id) ?? modelIconPath(sn, this.id);
        const standalone = ownsItsSession(eufy, sn);
        const guardMode = offersGuardMode(sn, manifest.codec, standalone, records);
        out.push({
          name: manifest.name,
          data: { sn },
          store: { model: manifest.model ?? null, modelName: manifest.modelName, codec: manifest.codec },
          capabilities: capabilitiesFor(manifest, this.id as Tile, undefined, standalone, !isCloud(this.homey), guardMode).capabilities,
          ...(icon ? { icon } : {}),
        });
      } catch (err) {
        // One unresolvable device must not empty the whole list.
        this.log(`skipping ${sn.slice(0, 5)}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return out;
  }
}

export default EufyDriverBase;
