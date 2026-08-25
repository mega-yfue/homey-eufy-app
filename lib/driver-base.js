/**
 * The base every eufy Homey driver extends.
 *
 * A driver contributes two things and nothing else: which SDK devices belong in its tile
 * (`accepts`), and any Flow wiring specific to its Homey device class. Pairing, login and the device
 * list are identical across all nine tiles and live here.
 */

import Homey from 'homey';
import { AuthState } from './session.js';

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

  /**
   * The pair session.
   *
   * One app-level login backs every tile, so an already-authenticated app skips straight to the
   * device list — the Hue-style flow where the second device you add costs no sign-in.
   */
  async onPair(session) {
    this.#authHandlers(session);

    session.setHandler('list_devices', async () => this.listDevices());

    session.setHandler('showView', async (view) => {
      if (view !== 'login_eufy') return;
      // Already signed in: don't make the user re-enter credentials to add a second device.
      if (this.homey.app.session.state === AuthState.Ok) {
        await session.showView('list_devices');
        return;
      }
      // Credentials are stored but the session lapsed — try them before asking again.
      if (this.homey.app.session.credentials()) {
        const status = await this.homey.app.session.login();
        if (status.state === AuthState.Ok) await session.showView('list_devices');
        else await session.emit('auth', status).catch(() => {});
      }
    });
  }

  /** Repair re-drives authentication only; the device itself is unchanged. */
  async onRepair(session) {
    this.#authHandlers(session);
  }

  /** The auth handlers shared by pair and repair. */
  #authHandlers(session) {
    const s = this.homey.app.session;

    session.setHandler('auth_status', async () => s.status());
    session.setHandler('login', async (data) => s.login(data));
    session.setHandler('captcha', async ({ answer }) => s.solveCaptcha(answer));
    session.setHandler('2fa', async ({ code }) => s.submitCode(code));

    // Push state changes so a view re-renders a new captcha without polling.
    const off = s.onChange((status) => {
      session.emit('auth', status).catch(() => {});
    });
    session.setHandler('disconnect', async () => off());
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
