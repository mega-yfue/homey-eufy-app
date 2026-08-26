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
import { MediaServer, type CameraSource } from './lib/media-server.js';
import { isCloud } from './lib/platform.js';
import { fetchRegions } from './lib/region.js';

/** What the media server needs of a paired device. Implemented only by the camera tiles. */
interface CameraCapable {
  cameraSource(): CameraSource | undefined;
}

/**
 * `homey.dashboards` is not in `homey-apps-sdk-v3-types@0.3.12` though it exists at runtime.
 * Declared here rather than cast at the call site, so there is one place to delete when the types
 * catch up — the same treatment `homey.videos` gets in `lib/camera-device.ts`.
 */
interface WidgetHandle {
  registerSettingAutocompleteListener(
    setting: string,
    listener: (query: string) => Promise<{ id: string; name: string }[]>,
  ): void;
}
interface ManagerDashboards {
  getWidget(id: string): WidgetHandle;
}

/** How often to re-read slow cloud state. The SDK default; exposed because it is worth tuning. */
const DEFAULT_POLL_MS = 600_000;

export class EufyApp extends Homey.App {
  registry!: Registry;
  session!: Session;
  /** One HTTP listener for every camera — see lib/media-server.ts for why it is not one per device. */
  media?: MediaServer;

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

    await this.startMedia();
    this.cacheCountryList().catch((err: unknown) => this.error('[app] country list', err));
    this.registerWidgets();
    this.log('Eufy app initialised');
  }

  /**
   * Let the widgets pick a device.
   *
   * An autocomplete rather than Homey's `devices` picker, because that hands back a Homey device id
   * and resolving one needs the Web API — which Homey Cloud does not allow. An autocomplete lets the
   * id BE the serial, which the registry is already keyed by, so nothing has to translate.
   */
  private registerWidgets(): void {
    const dashboards = (this.homey as unknown as { dashboards?: ManagerDashboards }).dashboards;
    if (!dashboards) {
      this.log('this Homey has no dashboards manager; widgets not registered');
      return;
    }

    const pick = (drivers: string[]) => async (query: string) => {
      const wanted = query.trim().toLowerCase();
      const out: { id: string; name: string }[] = [];
      for (const id of drivers) {
        let driver;
        try {
          driver = this.homey.drivers.getDriver(id);
        } catch {
          continue; // a driver with nothing paired
        }
        for (const device of driver.getDevices()) {
          const sn = (device.getData() as { sn?: string }).sn;
          const name = device.getName();
          if (!sn) continue;
          if (!wanted || name.toLowerCase().includes(wanted)) out.push({ id: sn, name });
        }
      }
      return out;
    };

    try {
      dashboards.getWidget('camera').registerSettingAutocompleteListener('camera', pick(['camera', 'doorbell']));
      dashboards.getWidget('guard').registerSettingAutocompleteListener('station', pick(['station']));
    } catch (err) {
      this.error('[app] could not register widget pickers', err);
    }
  }

  /**
   * Cache eufy's country list into settings for the settings page to read.
   *
   * Not an app API: Homey Cloud does not allow `api.js`, and this app ships for both platforms. The
   * settings page therefore reads a setting rather than calling the app, and this keeps that setting
   * fresh from the same source the pair view uses.
   */
  private async cacheCountryList(): Promise<void> {
    const { countries, source } = await fetchRegions();
    this.homey.settings.set('countryList', countries);
    if (source === 'fallback') this.log('[app] eufy region list unavailable — cached the built-in one');
  }

  /**
   * Start the media listener.
   *
   * Failure is not fatal: everything except live video keeps working, and a camera that cannot stream
   * is far better than an app that will not start.
   */
  private async startMedia(): Promise<void> {
    this.media = new MediaServer({
      // Only a camera device implements `cameraSource`; every other paired device resolves to
      // undefined, which the server answers as "not a camera" rather than opening anything.
      resolve: (sn) => (this.registry.get(sn) as Partial<CameraCapable> | undefined)?.cameraSource?.(),
      log: (...args) => this.log(...args),
      error: (...args) => this.error(...args),
      maxSessions: this.streamLimit(),
    });
    try {
      await this.media.listen(0);
    } catch (err) {
      this.error('[app] media server could not start; live video unavailable', err);
      this.media = undefined;
    }
  }

  /** Where the widget fetches this camera's retained thumbnail. */
  async snapshotUrlFor(sn: string): Promise<string> {
    if (!this.media) throw new Error('media server is not running');
    const port = this.media.address();
    const host = isCloud(this.homey) ? '127.0.0.1' : (await this.homey.cloud.getLocalAddress()).split(':')[0];
    return `http://${host}:${port}/snapshot/${sn}.jpg`;
  }

  /** How many cameras may stream at once, from settings. Clamped: each session costs real memory. */
  private streamLimit(): number {
    const configured = Number(this.homey.settings.get('maxSessions'));
    return Number.isFinite(configured) ? Math.min(6, Math.max(1, Math.round(configured))) : 2;
  }

  /**
   * The URL Homey should fetch this camera's playlist from.
   *
   * On Homey Pro the fetch comes from elsewhere on the network, so the URL is built from Homey's own
   * LAN address. On Homey Cloud there is no LAN address and the fetch happens inside the same
   * sandbox, so loopback is the honest answer — see lib/platform.ts.
   */
  async mediaUrlFor(sn: string): Promise<string> {
    if (!this.media) throw new Error('media server is not running');
    const port = this.media.address();
    const host = isCloud(this.homey) ? '127.0.0.1' : (await this.homey.cloud.getLocalAddress()).split(':')[0];
    return `http://${host}:${port}/live/${sn}/index.m3u8`;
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
