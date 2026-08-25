/**
 * The base every eufy Homey driver extends.
 *
 * A driver contributes one thing: which SDK devices belong in its tile (`accepts`). Pairing, login
 * and the device list are identical across all nine tiles and live here.
 *
 * Pairing uses Homey's own view templates — `login_credentials`, `loading`, `pincode`,
 * `list_devices`, `add_devices`, `done` — rather than hand-written HTML. Only the captcha has no
 * template, so it is the one custom view.
 *
 * The flow is a router, not a straight line, because a sign-in can demand a captcha, a 2FA code,
 * both, or neither:
 *
 *   country ──► login_credentials ──► loading ──┬──► captcha ──┐
 *                                        ▲       ├──► pincode ──┤
 *                                        └───────┴──────────────┘
 *                                                └──► list_devices ──► add_devices   (pair)
 *                                                └──► done                           (repair)
 *
 * `loading` is the only view that decides where to go, and it decides from the session's state. Every
 * challenge view returns to it. That keeps the branching in one place instead of spread across each
 * view's navigation.
 */

import Homey from 'homey';
import { AuthState, nextPairView } from './session.js';
import { fetchRegions, normaliseCountry } from './region.js';

export class EufyDriverBase extends Homey.Driver {
  /**
   * Whether a resolved SDK device belongs in this driver's tile.
   *
   * @param {object} _manifest the result of `device.describe()`
   * @param {object} _dev the SDK `Device`, for `has(capability)` tests
   * @returns {boolean}
   */
  accepts(_manifest, _dev) {
    throw new Error(`${this.constructor.name} must implement accepts()`);
  }

  async onPair(session) {
    this.#bind(session, 'pair');
  }

  /** Repair re-drives authentication only; the device itself is untouched. */
  async onRepair(session) {
    this.#bind(session, 'repair');
  }

  #bind(session, mode) {
    const auth = this.homey.app.session;

    session.setHandler('showView', async (view) => {
      try {
        // Already signed in: skip straight past the country and credentials views, so adding a
        // second device costs no sign-in. `loading` then routes on to the device list.
        if ((view === 'country' || view === 'login_credentials') && auth.state === AuthState.Ok) {
          return session.showView('loading');
        }
        if (view === 'loading') return session.showView(nextPairView(auth.state, mode));
      } catch (err) {
        this.error('[pair] showView', err);
      }
      return undefined;
    });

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

    session.setHandler('country', async (code) => {
      this.homey.settings.set('country', normaliseCountry(code));
      return true;
    });

    /**
     * The credentials template calls this with what the user typed.
     *
     * Throwing shows the message on the credentials view and keeps the user there, which is the right
     * outcome for a bad password. Returning `true` navigates to `loading`, which is also correct for
     * a captcha or 2FA challenge — those are progress, not failure.
     *
     * The country was chosen on the previous view and is read from settings by the session — the
     * credentials template has no room for a third field, and the choice has to be made before the
     * sign-in rather than alongside it.
     */
    session.setHandler('login', async ({ username, password }) => {
      const status = await auth.login({ email: username, password });
      if (status.state === AuthState.Fresh) {
        throw new Error(status.error || this.homey.__('error.sign_in_failed'));
      }
      return true;
    });

    // The captcha view PULLS its image when it is ready, rather than the driver pushing it on
    // showView. A push races the view's own listener registration; a pull cannot.
    session.setHandler('captcha_image', async () => auth.challenge?.image ?? null);

    session.setHandler('captcha', async (answer) => {
      await auth.solveCaptcha(String(answer ?? '').trim());
      return true;
    });

    // The pincode template hands over an array of digits, one per box.
    session.setHandler('pincode', async (code) => {
      await auth.submitCode(Array.isArray(code) ? code.join('') : String(code ?? ''));
      return true;
    });

    session.setHandler('list_devices', async () => this.listDevices());
  }

  /**
   * Devices for this tile, excluding ones already paired.
   *
   * The exclusion is what the old app lacked, and it is the source of a steady trickle of
   * duplicate-device reports: without it every pair session re-offers everything you already have.
   */
  async listDevices() {
    const eufy = this.homey.app.client;
    if (!eufy) throw new Error(this.homey.__('error.not_signed_in'));

    const paired = new Set(this.getDevices().map((d) => d.getData().sn));
    const records = await eufy.getDevices();
    const out = [];

    for (const record of records) {
      const sn = record.sn ?? record.device_sn;
      if (!sn || paired.has(sn)) continue;
      try {
        const dev = await eufy.getDevice(sn);
        const manifest = dev.describe();
        if (!this.accepts(manifest, dev)) continue;
        out.push({
          name: manifest.name,
          data: { sn },
          store: { model: manifest.model ?? null, modelName: manifest.modelName, codec: manifest.codec },
        });
      } catch (err) {
        // One unresolvable device must not empty the whole list.
        this.log(`skipping ${sn}: ${err?.message ?? err}`);
      }
    }
    return out;
  }
}

export default EufyDriverBase;
