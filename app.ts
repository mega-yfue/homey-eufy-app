/**
 * The Eufy app.
 *
 * Owns exactly one SDK client for the whole app. Drivers and devices never construct their own — a
 * second client would mean a second cloud session, and the cloud allows one per device identity.
 */

import Homey from 'homey';
import path from 'node:path';
import type { EufyMega } from '@mega-yfue/eufy-sdk';
import { Session, AuthState, type SessionHost } from './lib/session.js';
import { Registry } from './lib/registry.js';

/** How often to re-read slow cloud state. The SDK default; exposed because it is worth tuning. */
const DEFAULT_POLL_MS = 600_000;

export class EufyApp extends Homey.App {
  registry!: Registry;
  session!: Session;

  override async onInit(): Promise<void> {
    this.registry = new Registry(this);
    this.session = new Session({
      app: this as unknown as SessionHost,
      sessionPath: path.join('/userdata', 'eufy-session.json'),
    });

    // Re-attach the event fan-out whenever a login produces a client, including after a re-auth.
    this.session.onChange((status) => {
      if (status.state !== AuthState.Ok || !this.session.client) return;
      this.registry.attach(this.session.client);
      this.reconnectDevices().catch(this.error);
    });

    if (this.session.credentials()) {
      // Fire-and-forget: a Homey app must finish onInit promptly, and login can wait on 2FA forever.
      this.session.login().catch((err: unknown) => this.error('[app] initial login failed', err));
    } else {
      this.log('no credentials yet — pair a device to sign in');
    }

    this.log('Eufy app initialised');
  }

  /** The live SDK client, or `undefined` before a successful login. */
  get client(): EufyMega | undefined {
    return this.session?.state === AuthState.Ok ? this.session.client : undefined;
  }

  /**
   * SDK options this app imposes, merged into the client the session builds.
   *
   * `ffmpegPath` is deliberately absent until the app bundles a binary: the SDK resolves an absolute
   * path with no `PATH` lookup, which is how the media paths work on a host with no system ffmpeg,
   * but pointing at one that does not exist would turn a clean "unavailable" into a confusing error.
   */
  clientOptions(): Record<string, unknown> {
    const pollMs = Number(this.homey.settings.get('pollMs'));
    return {
      pollMs: Number.isFinite(pollMs) && pollMs >= 0 ? pollMs : DEFAULT_POLL_MS,
    };
  }

  /** Re-resolve every paired device against a freshly built client. */
  async reconnectDevices(): Promise<void> {
    for (const driver of Object.values(this.homey.drivers.getDrivers())) {
      for (const device of driver.getDevices()) {
        const connect = (device as { connect?: () => Promise<void> }).connect;
        if (typeof connect === 'function') await connect.call(device).catch(this.error);
      }
    }
  }

  override async onUninit(): Promise<void> {
    this.registry?.detach();
    await this.session?.destroy();
  }
}

// Homey instantiates the default export.
export default EufyApp;
