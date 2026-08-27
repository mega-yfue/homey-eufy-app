/**
 * The camera half of a device: a still image, and a live stream.
 *
 * Shared by the `camera` and `doorbell` tiles, which differ only in Homey device class and in the
 * doorbell's own events.
 *
 * Two images, as the old app had and users expect:
 *   - **Event** — the last push thumbnail. `snapshotStored()` does no network, P2P or transcoding, so
 *     it is free and works on any platform.
 *   - **Snapshot** — the last still taken from a live burst, refreshed ON DEMAND by the *Take a
 *     snapshot* Flow card. Homey calls an image's producer whenever it renders the tile, so a
 *     producer that captured live would open a P2P stream every time a dashboard drew this camera —
 *     on a battery camera, repeatedly, for nobody. The card is the trigger and the image is the
 *     result, which is the line the old app draws too.
 *
 * Taking one costs a media session, and something has to turn the encoded keyframe into a JPEG. Two
 * things can: the in-process Broadway decoder, which needs nothing installed but handles only H.264
 * Baseline, and the SDK's `snapshotLive()`, which handles anything but needs an `ffmpeg` binary. The
 * first is tried, the second catches what it cannot take.
 */

import type { Device as EufyDevice } from '@mega-yfue/eufy-sdk';
import { EufyDeviceBase } from './device-base.js';
import type { CameraSource } from './media-server.js';
import { UnsupportedStreamError, captureStill, type LiveSource } from './snapshot.js';

/**
 * `homey.videos` is not in `homey-apps-sdk-v3-types@0.3.12`, though it exists at runtime — the old
 * app uses `createVideoRTSP()` in production. Declared here rather than cast at the call site so
 * there is one place to delete when the types catch up.
 */
interface VideoHandle {
  registerVideoUrlListener(listener: () => Promise<{ url: string }>): void;
}
interface ManagerVideos {
  createVideoHLS(): Promise<VideoHandle>;
}

/** The camera methods the SDK binds, when it binds them. All are optional by contract. */
interface CameraActions {
  snapshotStored?(): Promise<Buffer>;
  snapshotLive?(opts?: Record<string, unknown>): Promise<{ jpeg: Buffer }>;
  recordFragments?(opts?: Record<string, unknown>): AsyncIterable<unknown> & { stop?: () => unknown };
  /** A shared consumer of the live pull — what the in-process decoder takes its keyframe from. */
  live?(opts?: Record<string, unknown>): Promise<LiveSource>;
}

export class EufyCameraDevice extends EufyDeviceBase {
  override async connect(): Promise<void> {
    await super.connect();
    if (!this.dev) return;
    await this.setupImages();
    await this.setupVideo();
  }

  private camera(): CameraActions | undefined {
    return (this.dev as (EufyDevice & { camera?: () => CameraActions | undefined }) | undefined)?.camera?.();
  }

  /**
   * Register the event and snapshot images.
   *
   * Neither producer opens a camera. The Event image reads a push thumbnail the SDK already holds,
   * and the Snapshot image serves the last still the *Take a snapshot* card produced — falling back
   * to the same push thumbnail until one has been taken, so the tile is never blank.
   */
  private async setupImages(): Promise<void> {
    const camera = this.camera();
    if (!camera) return;

    if (camera.snapshotStored && !this.eventImage) {
      this.eventImage = await this.registerImage('event', 'Event', () => camera.snapshotStored!());
    }
    if (this.canSnapshot(camera) && !this.snapshotImage) {
      this.snapshotImage = await this.registerImage('snapshot', 'Snapshot', async () => {
        if (this.lastStill) return this.lastStill;
        // Nothing taken yet. The push thumbnail is free and is a picture of the same camera, which
        // beats an empty tile until the card is run.
        if (camera.snapshotStored) return camera.snapshotStored();
        throw new Error(this.homey.__('error.action_unavailable'));
      });
    }
  }

  /** The last still taken, served by the Snapshot image. See {@link runClientAction}. */
  private lastStill?: Buffer;

  /**
   * Take a snapshot, on demand.
   *
   * The Flow card lands here. It captures, keeps the still, and tells Homey the image changed so
   * anything showing it re-reads — which is the only time a camera is opened for a still.
   */
  override async runClientAction(method: 'reboot' | 'snapshot'): Promise<void> {
    if (method !== 'snapshot') return super.runClientAction(method);
    this.lastStill = await this.takeSnapshot();
    await (this.snapshotImage as { update?: () => Promise<void> } | undefined)?.update?.();
    this.log(`snapshot taken (${this.lastStill.length} bytes)`);
  }

  /** Whether either decoder could produce a still for this device. */
  private canSnapshot(camera: CameraActions): boolean {
    return Boolean(camera.live) || Boolean(camera.snapshotLive && this.eufyApp.ffmpegPath);
  }

  /**
   * Which decoder this device's stream turned out to need.
   *
   * Remembered, but only for the one failure that is a property of the stream rather than of the
   * moment: an unsupported profile is the same on every keyframe, so re-opening the camera to be told
   * again would cost a media session per snapshot. A timeout or an offline camera is not remembered.
   */
  private decoder?: 'in-process' | 'ffmpeg';

  /**
   * A fresh still, from whichever decoder can produce one.
   *
   * Broadway first: it costs no binary, no download and no spawn, and works on Homey Cloud. It is
   * given nothing until it has read the stream's own parameter sets, so an unsupported profile is a
   * clean refusal rather than a wrong picture — and that refusal is what hands over to ffmpeg.
   */
  private async takeSnapshot(): Promise<Buffer> {
    // Coalesced, not queued. A snapshot OPENS A LIVE STREAM, so two overlapping requests would attach
    // two consumers to the same camera and decode the same keyframe twice — and a dashboard polling
    // `?fresh=1` makes that the normal case, not the rare one. Everyone waiting gets the same still,
    // which is what they would have got anyway: they asked within a second of each other.
    this.capturing ??= this.capture().finally(() => {
      this.capturing = undefined;
    });
    return this.capturing;
  }

  /** The capture in flight, so concurrent askers share one stream. See {@link takeSnapshot}. */
  private capturing?: Promise<Buffer>;

  private async capture(): Promise<Buffer> {
    const camera = this.camera();
    if (!camera) throw new Error(this.homey.__('error.unreachable'));

    if (camera.live && this.decoder !== 'ffmpeg') {
      try {
        const still = await captureStill(() => camera.live!());
        if (!this.decoder) this.log(`snapshot decoded in-process: ${still.width}×${still.height}`);
        this.decoder = 'in-process';
        return still.jpeg;
      } catch (err) {
        if (!(err instanceof UnsupportedStreamError)) throw err;
        this.log(`in-process decoding is not possible for this camera: ${err.message}`);
        this.decoder = 'ffmpeg';
        // The first camera that cannot be decoded here is what makes a binary worth fetching. Until
        // one turns up, this Homey downloads nothing.
        this.eufyApp.ensureFfmpeg();
      }
    }

    if (camera.snapshotLive && this.eufyApp.ffmpegPath) return (await camera.snapshotLive()).jpeg;
    throw new Error(this.homey.__('error.action_unavailable'));
  }

  private eventImage?: unknown;
  private snapshotImage?: unknown;

  /** Create a Homey image backed by a Buffer producer, and attach it to this device. */
  private async registerImage(id: string, title: string, produce: () => Promise<Buffer>): Promise<unknown> {
    const image = await this.homey.images.createImage();
    image.setStream(async (stream: NodeJS.WritableStream) => {
      stream.end(await produce());
    });
    await this.setCameraImage(id, title, image);
    return image;
  }

  /**
   * Hand Homey the URL of this camera's HLS playlist.
   *
   * The URL is resolved per request rather than once, because the media server's port is only known
   * after it binds and Homey's own address can change. Fetching that URL is what opens the camera —
   * see `media-server.ts`.
   */
  /** Whether the live video handle has been registered — see {@link setupVideo}. */
  private videoRegistered = false;

  private async setupVideo(): Promise<void> {
    if (!this.camera()?.recordFragments) return;
    // ONCE per device, like the images beside it. `connect()` runs again on every re-login and on
    // every `reconnectDevices`, and without this each pass built another video handle and registered
    // another URL listener against the same device — handles nothing ever released, accumulating for
    // as long as the app stayed up.
    if (this.videoRegistered) return;
    const videos = (this.homey as unknown as { videos?: ManagerVideos }).videos;
    if (!videos) {
      this.log('this Homey has no video support; live stream not registered');
      return;
    }

    try {
      const video = await videos.createVideoHLS();
      video.registerVideoUrlListener(async () => ({ url: await this.eufyApp.mediaUrlFor(this.sn) }));
      await (this as unknown as { setCameraVideo(id: string, title: string, v: unknown): Promise<void> })
        .setCameraVideo('live', 'Live', video);
      this.videoRegistered = true;
    } catch (err) {
      this.error('could not register live video', err);
    }
  }

  /** What the media server needs to serve this camera. */
  cameraSource(): CameraSource | undefined {
    const camera = this.camera();
    if (!camera?.recordFragments) return undefined;

    return {
      open: async ({ onInit, onFragment, onEnd, onError }) => {
        const handle = camera.recordFragments!();
        // Drained in the background: the server wants the session open, not the first fragment.
        void (async () => {
          try {
            let first = true;
            for await (const chunk of handle) {
              const { data, duration } = chunk as { data?: Buffer; duration?: number };
              if (!data) continue;
              if (first) {
                onInit(data);
                first = false;
                continue;
              }
              onFragment(data, duration ?? 0);
            }
            // Ran to completion: the camera stopped on its own, most often a battery camera whose
            // stream budget expired. Not a fault, but the session must close rather than serve the
            // last few fragments over and over.
            onEnd();
          } catch (err) {
            onError(err);
          }
        })();
        return () => {
          handle.stop?.();
        };
      },
      snapshotStored: camera.snapshotStored ? async () => camera.snapshotStored!() : undefined,
      // `?fresh=1` is someone deliberately asking for a new one, so it still captures — unlike the
      // image producer, which Homey calls whenever it feels like drawing the tile.
      snapshotLive: this.canSnapshot(camera) ? () => this.takeSnapshot() : undefined,
    };
  }
}

export default EufyCameraDevice;
