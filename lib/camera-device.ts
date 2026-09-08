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
 * Live video is **eufy's own RTSP server** and only that: Homey's player pulls straight from the
 * station, so no video ever enters this process — the app is out of the media path entirely. It
 * exists on a camera that reports the publish switch and where there is a LAN to reach the station
 * on; a camera without it simply has no live tile. See {@link EufyCameraDevice.setupRtspVideo} and
 * lib/rtsp-video.ts. There is no other live path — the app holds no media server of its own.
 *
 * A snapshot is decoded IN-PROCESS, and only in-process: `camera().live()` delivers Annex-B frames over
 * P2P, `lib/snapshot.ts` takes the first decodable keyframe and encodes a JPEG — H.265 through the WASM
 * decoder in lib/hevc.ts, which is the path this fleet uses, and H.264 Baseline through Broadway. No
 * binary is spawned, no binary is downloaded, and nothing here depends on one, which is what makes a
 * snapshot work identically on a Homey Pro — where a build landed in the writable `/userdata` is
 * measured refusing `execve`, so the only working shape would be one shipped per architecture in the
 * bundle — and on Homey Cloud, which spawns nothing at all.
 *
 * Two costs are stated rather than worked around. **H.264 Main and High have no Snapshot image** — a
 * decoder covering them exists and was rejected on weight, since nothing here emits them; such a camera
 * still shows its last detection on the Event image, which needs no decoder at all. And a 1080p H.265
 * capture peaks around **+57 MB** of heap-plus-external, released on close, which is why the decoder is
 * per-capture and the encode is bounded. See
 * [investigations/in-process-decoders.md](../docs/investigations/in-process-decoders.md).
 */

import type { Device as EufyDevice } from '@mega-yfue/eufy-sdk';
import { EufyDeviceBase } from './device-base.js';
import { isDetection } from './flow.js';
import { LastGoodImage } from './last-good-image.js';
import {
  PLACEHOLDER_DISABLED_JPEG,
  PLACEHOLDER_OFFLINE_JPEG,
  PLACEHOLDER_UNAVAILABLE_JPEG,
} from './placeholder-image.js';
import { headroomFor, memory } from './memory.js';
import { isCloud } from './platform.js';
import { generateCredentials, redactUrl, type RtspCredentials } from './rtsp.js';
import { RtspPublication, type RtspCapability } from './rtsp-video.js';
import { UnsupportedStreamError, captureStill, type LiveSource } from './snapshot.js';

/**
 * What one snapshot may cost this process, in MB — the figure the headroom gate is measured against.
 *
 * Two measured parts, and the first is the surprise. Opening the live P2P stream a capture needs in
 * order to read the stream's profile takes a **~24 MB** glibc arena block that is never returned, and
 * it is charged even when the profile is then refused and nothing is decoded. On top of that a 1080p
 * H.265 capture peaks at about **+57 MB** while it runs. 80 covers both, which is the honest number for
 * "may I start one of these" rather than the smaller one for "how big is the picture".
 *
 * See docs/investigations/malloc-arenas.md and in-process-decoders.md; every figure there is measured
 * rather than estimated.
 */
const SNAPSHOT_COST_MB = 80;

/**
 * `homey.videos` is not in `homey-apps-sdk-v3-types@0.3.12`, though it exists at runtime — the old
 * app uses `createVideoRTSP()` in production. Declared here rather than cast at the call site so
 * there is one place to delete when the types catch up.
 */
interface VideoHandle {
  registerVideoUrlListener(listener: () => Promise<{ url: string }>): void;
}
interface ManagerVideos {
  createVideoRTSP?(): Promise<VideoHandle>;
}


/** Where this camera's live video comes from, once one has been registered. */
type VideoPath = 'rtsp';

/** The camera methods the SDK binds, when it binds them. All are optional by contract. */
interface CameraActions {
  snapshotStored?(): Promise<Buffer>;
  snapshotLive?(opts?: Record<string, unknown>): Promise<{ jpeg: Buffer }>;
  /** A shared consumer of the live pull — what the in-process decoder takes its keyframe from. */
  live?(opts?: Record<string, unknown>): Promise<LiveSource>;
}

export class EufyCameraDevice extends EufyDeviceBase {
  override async connect(): Promise<void> {
    await super.connect();
    if (!this.dev) return;
    // Video first: whether this camera publishes over RTSP decides how a still is taken, and
    // `setupImages` only registers an image when something can produce one.
    await this.setupVideo();
    await this.setupImages();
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

  /**
   * Refresh the Event image when a detection arrives.
   *
   * The Event image serves `snapshotStored()` — the latest push thumbnail the SDK retains — and a
   * detection push (motion, a face, a doorbell press) is exactly when that thumbnail changes. Homey
   * only re-reads an image when told to, so without this the Event tile keeps showing the PREVIOUS
   * event's picture until Homey happens to redraw. A detection is also the only event that carries a
   * fresh picture: a battery reading or a guard-mode change does not, so those are left alone.
   *
   * `isDetection` is the same set the generic "Anything was detected" card uses, doorbell press
   * included. The refresh reads a retained buffer — no camera is opened — so it is cheap to do on
   * every detection.
   */
  override async onEufyEvent(event: unknown): Promise<void> {
    await super.onEufyEvent(event);
    const name = (event as { eventName?: string } | undefined)?.eventName;
    if (name && isDetection(name)) await this.refreshEventImage();
  }

  /** Tell Homey the Event image changed, so anything showing it re-reads the new thumbnail. */
  private async refreshEventImage(): Promise<void> {
    const image = this.eventImage as { update?: () => Promise<void> } | undefined;
    if (!image?.update) return;
    try {
      await image.update();
      this.log('event image refreshed on detection');
    } catch (err) {
      // The thumbnail may not have decoded yet, or the camera may retain none — the next detection or
      // a tile redraw picks it up. Worth a line, not a throw.
      this.log('event image refresh failed', err);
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

  /**
   * Whether a still can be produced for this device at all.
   *
   * Two conditions, and the second is about the HOST rather than the camera. A capture must open a live
   * P2P stream before it can read the profile off the first keyframe, and on a memory-limited host that
   * open costs a ~24 MB glibc arena block permanently — measured, and it is charged whether the frame
   * is then decoded or refused (docs/investigations/malloc-arenas.md). The decoder's own floor sits on
   * top of it. So the image is only offered where the platform's own limit can be shown to have room
   * for that, and the decision is logged with the numbers behind it, because this gate can only see a
   * cgroup and the limit that kills an app here is a userspace watchdog reading `mem.rss`.
   */
  private canSnapshot(camera: CameraActions): boolean {
    if (!camera.live) return false;
    const budget = headroomFor(SNAPSHOT_COST_MB);
    if (!budget.ok) this.log(`no Snapshot image on this host: ${budget.why}`);
    return budget.ok;
  }

  /**
   * That this camera's stream is one the decoder must not be given.
   *
   * Remembered, and it is the one failure worth remembering: an unsupported profile is a property of the
   * stream, so every keyframe after the first says the same thing and re-opening the camera to be told
   * again would cost a media session per snapshot. A timeout or an offline camera is NOT remembered —
   * those are properties of the moment.
   */
  private refused = false;

  /**
   * A fresh still, decoded in this process.
   *
   * The decoder is given nothing until it has read the stream's own parameter sets, so a profile it
   * cannot handle is a refusal by name on the first keyframe rather than a camera reopened for every
   * snapshot afterwards.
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
    if (!camera?.live || this.refused) throw new Error(this.homey.__('error.action_unavailable'));

    // Re-checked here, not just at registration: the image is registered once at start-up and the
    // headroom that existed then is spent by everything the app has done since. This is the last point
    // before the stream — and the stream is what costs.
    const budget = headroomFor(SNAPSHOT_COST_MB);
    if (!budget.ok) {
      this.log(`refusing a snapshot to stay under the memory limit: ${budget.why}`);
      throw new Error(this.homey.__('error.action_unavailable'));
    }

    // Memory on open and close, as every media path here does — and this one earns it. Decoding a 1080p
    // H.265 keyframe in-process was measured peaking around 57 MB of heap-plus-external, transient and
    // released on close. On a host with a hard limit, that number is the first thing anyone will want
    // after an unexplained restart.
    const before = memory();
    try {
      const still = await captureStill(() => camera.live!());
      const after = memory();
      this.log(
        `snapshot decoded in-process: ${still.width}×${still.height}, ` +
          `memory ${before.heapMb + before.externalMb} → ${after.heapMb + after.externalMb} MB`,
      );
      return still.jpeg;
    } catch (err) {
      if (!(err instanceof UnsupportedStreamError)) throw err;
      // A property of the stream, not of the moment. Nothing follows this: the app ships no binary and
      // no second decoder for these profiles — the camera has no Snapshot image, and says so.
      this.refused = true;
      this.log(`no snapshot for this camera: ${err.message}`);
      throw new Error(this.homey.__('error.action_unavailable'));
    }
  }

  private eventImage?: unknown;
  private snapshotImage?: unknown;

  /**
   * Create a Homey image backed by a Buffer producer, and attach it to this device.
   *
   * The producer is wrapped in a {@link LastGoodImage}, so a render whose capture fails serves the last
   * good picture — or a "No image" placeholder if none — rather than a broken image. Homey calls the
   * stream on every render, so the wrapper's cache is shared across them.
   */
  private async registerImage(id: string, title: string, produce: () => Promise<Buffer>): Promise<unknown> {
    const cache = new LastGoodImage({
      produce,
      placeholder: () => this.placeholderFor(),
      log: (...a) => this.log(`[image ${id}]`, ...a),
    });
    const image = await this.homey.images.createImage();
    image.setStream(async (stream: NodeJS.WritableStream) => {
      stream.end(await cache.get());
    });
    await this.setCameraImage(id, title, image);
    return image;
  }

  /**
   * Which placeholder a camera image should fall back to, by WHY there is nothing to show.
   *
   * Camera switched off → "camera off"; device unreachable → "camera offline"; otherwise → "no image".
   * The same three the sibling SDK consumer ships, selected from state this device already tracks
   * (`onoff` and Homey availability) rather than a snapshot mode.
   */
  private placeholderFor(): Buffer {
    if (this.hasCapability('onoff') && this.getCapabilityValue('onoff') === false) return PLACEHOLDER_DISABLED_JPEG;
    if (!this.getAvailable()) return PLACEHOLDER_OFFLINE_JPEG;
    return PLACEHOLDER_UNAVAILABLE_JPEG;
  }

  /** Which path the registered live video uses, or `undefined` before one is registered. */
  private videoPath?: VideoPath;

  /** This camera's RTSP publication, while one is registered. See lib/rtsp-video.ts. */
  private publication?: RtspPublication;

  /**
   * Register live video, preferring eufy's own RTSP server.
   *
   * RTSP is the only path, and the shorter one by a long way: Homey's player pulls straight from the
   * station, so the video never enters this process — no P2P session here, no muxer, no rolling
   * window of 1080p fragments on a memory-constrained Homey. Where RTSP cannot be registered — a
   * camera that does not report the publish switch, Homey Cloud (no LAN to reach a station on), or a
   * camera whose address or path this app cannot confirm — the tile simply has no live video.
   *
   * ONCE per device. `connect()` runs again on every re-login and on every `reconnectDevices`, and
   * without this each pass built another video handle and registered another URL listener against the
   * same device — handles nothing ever released, accumulating for as long as the app stayed up.
   */
  private async setupVideo(): Promise<void> {
    if (this.videoPath) return;
    const videos = (this.homey as unknown as { videos?: ManagerVideos }).videos;
    if (!videos) {
      this.log('this Homey has no video support; live stream not registered');
      return;
    }

    // Live video is RTSP, and only RTSP: the station serves it and this app stays out of the media
    // path entirely — no P2P pull, no muxer, no per-viewer peer, nothing held in the app's memory.
    // A camera whose RTSP cannot be registered simply has no live tile (snapshots are separate).
    if (await this.setupRtspVideo(videos)) return;
    this.log('RTSP video could not be registered on this camera; no live video');
  }

  /**
   * Register live video over eufy's own RTSP server, if this camera has one we can reach.
   *
   * Nothing is published here — registering costs a handle, not a camera. The publication happens in
   * the URL listener, when a viewer actually opens the tile, and lapses when nobody has asked for a
   * while: a station serves ONE attached camera at a time, so publishing all four on connect would
   * have them silently withdraw each other, and a camera left publishing encodes continuously.
   *
   * Returns whether it registered. `false` means this camera gets no live video (there is no other
   * live path).
   */
  private async setupRtspVideo(videos: ManagerVideos): Promise<boolean> {
    const rtsp = this.rtsp();
    if (!rtsp) return false;
    if (!videos.createVideoRTSP) {
      this.log('this Homey offers no RTSP video registration');
      return false;
    }
    if (isCloud(this.homey)) {
      // The app runs in Athom's datacenter with no route to the customer's LAN, so a station address
      // is unreachable by construction — and RTSP is the only live path, so a Cloud camera has no live
      // video (snapshots, which go through the SDK, still work).
      this.log('Homey Cloud has no LAN route to the station; no live video');
      return false;
    }
    // No proof, no memory: the accessor IS the device's own evidence (a device advertises the
    // publish switch or does not get it), and everything else — the address, the served path — is
    // resolved fresh from the device and its station at play time. What worked or failed last week
    // is not stored anywhere; the devices are asked again.
    try {
      const publication = await this.publicationFor(rtsp);
      // REGISTERED, not handed out. The URL below is a LAN address, and a LAN address given straight
      // to a client only works for a client on that LAN. Registering it means Homey's own go2rtc —
      // which runs inside the customer's home — pulls it locally and relays it out, so the viewer can
      // be anywhere. Turning this into "surface the URL" would remove remote viewing without touching
      // a line that mentions it. See docs/plan/04-media.md.
      const video = await videos.createVideoRTSP();
      video.registerVideoUrlListener(async () => {
        const url = await publication.url();
        if (!url) {
          this.error('RTSP is not answering on this camera (no station address, no served path, or nothing listening)');
          throw new Error(this.homey.__('error.unreachable'));
        }
        this.log(`live: ${redactUrl(url)}`);
        return { url };
      });
      await this.registerVideo(video);

      this.publication = publication;
      this.videoPath = 'rtsp';
      this.log("live video over eufy's own RTSP");
      return true;
    } catch (err) {
      this.error('could not register RTSP video; this camera has no live video', err);
      return false;
    }
  }

  /** One publication per device, built the same way whether it is being proved or used. */
  private async publicationFor(rtsp: RtspCapability): Promise<RtspPublication> {
    return new RtspPublication({
      rtsp,
      // The app OWNS the credentials: the device does not report its RTSP URL on this hardware
      // (HomeBase-attached cameras push nothing back), so the URL is ASSEMBLED from a pair this app
      // sets with requireAuth and knows. Minted once per camera and kept in the device store.
      credentials: await this.rtspCredentials(),
      // The serving station's LAN address — where the stream is reached. A user-supplied host wins;
      // otherwise it is read from the station's cloud record. `undefined` there means no live video
      // until one is set (the record can carry no private IP for some devices).
      lanIp: async () => this.textSetting('rtspHost') ?? (await this.eufyApp.lanIpFor(this.sn)),
      // A path the user pinned, skipping discovery. Confirmed with a DESCRIBE before use regardless.
      path: () => this.textSetting('rtspPath'),
      // Device truth for the publish switch (param 1145, reported back as `rtspStream`): a
      // publication the vendor app or a NAS setup already turned on keeps its switch — not
      // re-written, not withdrawn — though its credentials are still (re)written so the app knows the
      // pair. Only a camera that was OFF is enabled here, and only that one withdrawn.
      isPublished: () => {
        const v = this.dev?.getProperties()['rtspStream']?.value;
        return typeof v === 'boolean' ? v : undefined;
      },
      // Homey's own timers, so the operation bound is cleared on app teardown and a P2P publish/read
      // that never returns cannot leave the camera encoding — see lib/rtsp-video.ts `bounded`.
      clock: {
        setTimeout: (fn, ms) => this.homey.setTimeout(fn, ms),
        clearTimeout: (handle) => this.homey.clearTimeout(handle as never),
      },
      log: (...args) => this.log(...args),
    });
  }

  /** A text device setting, or `undefined` when it is empty — which is how Homey stores "unset". */
  private textSetting(key: string): string | undefined {
    const raw = this.getSetting(key) as unknown;
    const value = typeof raw === 'string' ? raw.trim() : '';
    return value === '' ? undefined : value;
  }

  /**
   * `dev.rtsp()`, present only on a camera that reports the publish switch (param 1145).
   *
   * Carries `publish()`, `withdraw()` and `requireAuth()` — the app publishes and writes its own
   * credentials, then assembles the URL (the device does not report one). Fetched fresh each call.
   */
  private rtsp(): RtspCapability | undefined {
    return (this.dev as (EufyDevice & { rtsp?: () => RtspCapability | undefined }) | undefined)?.rtsp?.();
  }

  /** The device-store key holding this camera's minted RTSP credentials. Per device, never logged. */
  private static readonly RTSP_STORE_KEY = 'rtspCredentials';

  /**
   * This camera's RTSP credentials, minted once and kept in the device store.
   *
   * Per device rather than per app: they are written to the camera itself, and a shared secret would
   * mean one camera's leaked URL opened every other. Kept in the store so a restart does not re-mint
   * them, and so the URL Homey plays stays stable across one.
   */
  private async rtspCredentials(): Promise<RtspCredentials> {
    const stored = this.getStoreValue(EufyCameraDevice.RTSP_STORE_KEY) as RtspCredentials | undefined;
    if (stored?.username && stored.password) return stored;
    const fresh = generateCredentials();
    await this.setStoreValue(EufyCameraDevice.RTSP_STORE_KEY, fresh);
    return fresh;
  }

  /**
   * Attach a video handle to this device.
   *
   * NOT named `setCameraVideo`: that is Homey's own three-argument method on `Device`, and a
   * same-named override would shadow it — the cast below would then resolve back to this method and
   * recurse rather than reaching the platform. `setCameraVideo` is missing from
   * `homey-apps-sdk-v3-types@0.3.12` though it exists at runtime, which is what the cast is for.
   */
  private async registerVideo(video: unknown): Promise<void> {
    await (this as unknown as { setCameraVideo(id: string, title: string, v: unknown): Promise<void> })
      .setCameraVideo('live', 'Live', video);
  }

  /** Stop publishing when this device goes away — nothing else will. */
  override async onDeleted(): Promise<void> {
    await this.publication?.release();
    await super.onDeleted();
  }

  override async onUninit(): Promise<void> {
    await this.publication?.release();
    await super.onUninit();
  }

}

export default EufyCameraDevice;
