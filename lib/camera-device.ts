/**
 * The camera half of a device: a still image, and a live stream.
 *
 * Shared by the `camera` and `doorbell` tiles, which differ only in Homey device class and in the
 * doorbell's own events.
 *
 * Two images, as the old app had and users expect:
 *   - **Event** — the last push thumbnail. `snapshotStored()` does no network, P2P or transcoding, so
 *     it is free and works on any platform.
 *   - **Snapshot** — the last still taken from a live burst, refreshed ON DEMAND by the tile's
 *     *Take a snapshot* button or the Flow card of the same name. Homey calls an image's producer
 *     whenever it renders the tile, so a producer that captured live would open a P2P stream every
 *     time a dashboard drew this camera — on a battery camera, repeatedly, for nobody. The press is
 *     the trigger and the image is the result, which is the line the old app draws too.
 *
 * Live video is **eufy's own RTSP server** wherever the station will serve it: Homey's player pulls
 * straight from the station, so no video enters this process and the app is out of the media path
 * entirely. See {@link EufyCameraDevice.setupRtspVideo} and lib/rtsp-video.ts.
 *
 * Where it will not — a HomeBase 3 on older firmware refuses TCP 554 — the app can relay the P2P stream
 * itself over loopback (lib/live-egress.ts). That is the one path where video passes through this process,
 * and the only one that costs memory this app does not otherwise need, so it is opt-in per camera —
 * except behind a HomeBase S1 Pro, which cannot switch RTSP on at all, so the relay is the only live
 * video its cameras can have.
 *
 * All three answers live in one per-device control, the `eufy_live_video` capability: off, RTSP only
 * (the default), or RTSP with the relay behind it. A capability rather than a driver setting because
 * Homey's settings schema is static per driver — see lib/preferences.ts. **Off is a real choice.** RTSP costs no memory, but registering it still
 * publishes the camera at play time — which wakes it, spends its battery, and takes the station's one
 * serving slot from a sibling. A camera nobody watches should be asked for none of that.
 *
 * A snapshot takes the cheapest route that can produce one, in this order: a stream the station is
 * ALREADY serving, the same stream after asking for it (an ordinary publication, withdrawn by the
 * ordinary idle window), and only then the P2P pull. The first two hand the address to an `ffmpeg`
 * child that connects to the station itself, so no video crosses this process at all.
 *
 * The P2P route is decoded in a CHILD PROCESS too: `camera().live()` delivers Annex-B frames,
 * `lib/snapshot.ts` takes the first keyframe that carries parameter sets, and `ffmpeg` turns it into a
 * JPEG — access unit in on stdin, picture out on stdout. The platform does not charge an app for a
 * child's memory, so a capture costs this process about a megabyte; the in-process decoders that used
 * to do this cost ~50 MB and did not fit under a Homey Pro's forced stop. What it does cost is a live
 * pull through this app, which is why it is last.
 *
 * Two costs are stated rather than worked around. **A host that cannot run a binary has no Snapshot
 * image at all** — Homey Cloud spawns nothing, ever — and such a camera still shows its last detection
 * on the Event image, which needs no decoder. And the binary is fetched once per host (~57 MB into
 * `/userdata`), so the first capture on a fresh install takes a few seconds longer than the rest. See
 * [investigations/in-process-decoders.md](../docs/investigations/in-process-decoders.md).
 */

import { once } from 'node:events';
import { connect } from 'node:net';
import type { Device as EufyDevice } from '@mega-yfue/eufy-sdk';
import { EufyDeviceBase } from './device-base.js';
import { WAIT_ARG, isDetection, type ClientQuestion } from './flow.js';
import { EventImageWatch, MAX_WAIT_SECONDS, waitSecondsFrom } from './event-image.js';
import { reproConfigFrom, reproTargets, runRepro, variantJpeg, type ReproConfig } from './event-image-repro.js';
import { LastGoodImage, isBoundedJpeg } from './last-good-image.js';
import { SnapshotImageSource } from './snapshot-image.js';
import {
  PLACEHOLDER_DISABLED_JPEG,
  PLACEHOLDER_OFFLINE_JPEG,
  PLACEHOLDER_UNAVAILABLE_JPEG,
} from './placeholder-image.js';
import { memory, memorySuffix } from './memory.js';
import {
  EVENT_IMAGE_WAIT_SETTING,
  LIVE_VIDEO_RESTART_DEFAULTED,
  LIVE_VIDEO_RESTART_SETTING,
  LIVE_VIDEO_SETTING,
  liveVideoFrom,
  restartDefaultsOn,
  type LiveVideo,
} from './preferences.js';
import { isCloud, isVideoUnsupported } from './platform.js';
import { reportedScalars } from './reported-scalars.js';
import { ownsItsSession } from './station-liveness.js';
import { buildDirectBinaryBody, freshestLanIp, isStationSerial } from '@mega-yfue/eufy-sdk';
import { randomBytes } from 'node:crypto';
import { recoverTrial, runTrial, trialSummary, type RtspTrialPorts, type TrialMarker } from './rtsp-trial.js';
import { describeSdp, describeStatus, redactUrl } from './rtsp.js';
import { RtspPublication, type RtspCapability } from './rtsp-video.js';
import { RawVideo, rawCodec } from './raw-video.js';
import { withTimeout, type TimeoutClock } from './with-timeout.js';
import { RtspRelay, type StationEnd } from './rtsp-relay.js';
import { RepeatFilter } from './log-repeat.js';
import { UnsupportedStreamError, captureStill, type LiveSource } from './snapshot.js';
import { grabStill, jpegSize, resolveFfmpeg } from './ffmpeg.js';
import { MAX_DIMENSION } from './still.js';
import { localBaseUrl, type LegacyHost } from './legacy-apps.js';
import type { LiveEgress } from './live-egress.js';
import { SNAPSHOT_CAPABILITY, type Binding } from './capability-map.js';

/**
 * `homey.videos` is not in `homey-apps-sdk-v3-types@0.3.12`, though it exists at runtime. Declared here rather than cast at the call site so
 * there is one place to delete when the types catch up.
 */
interface VideoHandle {
  registerVideoUrlListener(listener: () => Promise<{ url: string }>): void;
}
interface ManagerVideos {
  /**
   * "Any VLC-supported URL, and the front-end will try to play it." The `demuxer` option is
   * documented as taking `'h264' | 'h265' | 'mpegts' | 'ts'` for RAW streams — which is what a camera
   * sends before anything wraps it.
   */
  createVideoOther?(options?: { demuxer?: string; disableWebRTCProxy?: boolean }): Promise<VideoHandle>;
  /** Frees a handle this app registered. Best-effort: it is only used to drop a path being replaced. */
  unregisterVideo?(video: VideoHandle): Promise<void>;
}


/**
 * How old a `rtspStream` reading may be before it stops meaning anything.
 *
 * The SDK caches properties and refreshes them from realtime; this app sets no freshness policy, so
 * with P2P down the value simply stops moving. Long enough that a publish or withdraw echo has had
 * every chance to land, short enough that yesterday's reading is not evidence about today.
 */
const PUBLISH_READING_STALE_MS = 120_000;

/**
 * The least time between two restarts of a stream the camera ended. A camera's own limit is about five
 * minutes, so a stream ended again sooner than this was not served again at all.
 */
const RESTART_SPACING_MS = 60_000;

/** Device store key: whether this app turned this camera's RTSP publish switch on. */
const RTSP_OWNED = 'rtspOwned';

/**
 * Device store key: the app version in which a camera that never served RTSP failed to, so it went to the relay.
 *
 * Such a camera goes straight to P2P, because the wait for RTSP outlasts Homey's 10 s limit. An app update
 * or a change of the Live video setting tries RTSP again.
 */
const RTSP_NOT_SERVED = 'rtspNotServed';

/** How long a snapshot waits for RTSP: a station that serves does so within 2 s, and P2P needs about 4 of Homey's 10. */
const SNAPSHOT_RTSP_MS = 4_000;

/**
 * TEST BRANCH: the store keys of lib/rtsp-trial.ts. The marker is an unfinished run; the other is the app
 * version that last tested this camera, so a camera is woken for it once per version, not at every start.
 */
const RTSP_TRIAL_VERSION = 'rtspTrialVersion';
const RTSP_TRIAL_MARKER = 'rtspTrialMarker';

/**
 * TEST BRANCH: how long after bring-up the trial starts. A camera can report its RTSP switch late, and one
 * that does must not be tested: its RTSP may be in use, and the trial would switch it off.
 */
const RTSP_TRIAL_DELAY_MS = 60_000;

/**
 * TEST BRANCH: the only model a published build tests. `homey app run` (`DEBUG=1`) tests every camera, at
 * every start, so the run can be watched on hardware that is not this model.
 */
const RTSP_TRIAL_MODEL = 'T81A0';

/**
 * Device store key: the codec this camera's live frames last carried, `h264` or `h265`.
 *
 * Homey fixes a raw stream's demuxer when the video is registered, before any frame arrives, and no
 * device record states the codec ahead of a stream: it is known only from the frames themselves.
 */
const LIVE_CODEC = 'liveCodec';

/** How long this Homey's own LAN address gets to answer before a viewer is given loopback. */
const LAN_PROBE_MS = 1_000;

/**
 * The raw demuxer for a camera whose codec has never been seen: `h265`, what the fleet sends behind
 * every station but a HomeBase 3. A camera that turns out otherwise is re-registered by its first pull.
 */
const DEFAULT_DEMUXER = 'h265';

/** The raw demuxers Homey documents for `createVideoOther` that a camera codec maps onto. */
function demuxerFor(codec: unknown): 'h264' | 'h265' | undefined {
  return codec === 'h264' || codec === 'h265' ? codec : undefined;
}

/** Device setting: the address this camera last published on, shown for a NAS or a player. */
const RTSP_URL = 'rtspUrl';

/** Device setting: what live video this app actually registered, and why. See `recordVideoStatus`. */
const LIVE_VIDEO_STATUS = 'liveVideoStatus';

/**
 * How long a snapshot waits to learn whether the published stream is alive.
 *
 * Tight on purpose: this sits in front of the P2P capture, so every millisecond it spends is added to
 * the answer when it decides P2P is the route. A serving station replies in well under this, and a
 * station without an RTSP server refuses the connection outright, which costs nothing at all.
 */
const RTSP_PROBE_MS = 1_000;

/**
 * The largest picture {@link EufyCameraDevice.widgetStill} hands over.
 *
 * A widget receives the picture as base64 inside a JSON answer, a third larger than the JPEG and
 * held as one string for the length of the request; a camera still is a few hundred kilobytes, so
 * 2 MB refuses only a payload that is not one.
 */
const WIDGET_STILL_MAX_BYTES = 2 * 1024 * 1024;

/** How long after a simulated detection its picture lands — a thumbnail download's typical delay. */
const REPRO_DOWNLOAD_MS = 1_500;

/** Where this camera's live video comes from, once one has been registered. */
type VideoPath = 'rtsp' | 'local';

/** The camera methods the SDK binds, when it binds them. All are optional by contract. */
interface CameraActions {
  snapshotStored?(): Promise<Buffer>;
  snapshotLive?(opts?: Record<string, unknown>): Promise<{ jpeg: Buffer }>;
  /** A shared consumer of the live pull — what the in-process decoder takes its keyframe from. */
  live?(opts?: Record<string, unknown>): Promise<LiveSource>;
}

export class EufyCameraDevice extends EufyDeviceBase {
  /** The camera's own bring-up while one runs, joined by every concurrent {@link connect}. */
  private cameraBringUp?: Promise<void>;

  /**
   * The base bring-up, then the camera's own: reclaim a leftover publication, register video and
   * images.
   *
   * ONE AT A TIME. The base joins concurrent callers of its own part — a device's `onInit` and
   * `reconnectDevices` arrive together at sign-in — but every caller then returns here, so without
   * this each of them ran the camera's part too: two reclaims sending the same withdraw, and two
   * video setups racing past the `videoPath` guard before either had set it. A caller that joined
   * runs it again only when the client moved on under the run, as the base does.
   */
  override async connect(): Promise<void> {
    while (this.cameraBringUp) {
      await this.cameraBringUp;
      if (this.connected) return;
    }
    this.cameraBringUp = (async () => {
      await super.connect();
      if (!this.dev) return;
      await this.defaultStreamRestart();
      await this.reclaimPublication();
      this.scheduleTrial();
      // Video first: whether this camera publishes over RTSP decides how a still is taken, and
      // `setupImages` only registers an image when something can produce one.
      await this.setupVideo();
      await this.setupImages();
      this.registerSnapshotListener();
      this.startEventImageRepro();
    })().finally(() => {
      this.cameraBringUp = undefined;
    });
    return this.cameraBringUp;
  }

  /**
   * Wire the tile's snapshot button to the same work the Flow card runs.
   *
   * Registered ONCE per process and independently of whether the capability is installed yet: the
   * capability arrives from a reconcile, which can land after this (and again after a re-login), and
   * a Homey listener is a local registration that simply never fires without one. Registering it here
   * rather than in `registerWriteListeners` is what the absence of a binding means — there is no
   * property behind this button, so there is nothing for the generic write path to write.
   *
   * A press is the value Homey sends and nothing else; a momentary capability has no state to keep,
   * so the press is dropped on the floor and the work is what answers. Failures propagate: Homey
   * shows what `runClientAction` threw, which is already the localised "not available" sentence for
   * the cases a camera genuinely cannot serve.
   */
  private registerSnapshotListener(): void {
    if (this.snapshotListening) return;
    this.snapshotListening = true;
    this.registerCapabilityListener(SNAPSHOT_CAPABILITY, async () => {
      this.log('snapshot requested from the tile');
      await this.runClientAction('snapshot');
    });
  }

  private snapshotListening = false;

  private camera(): CameraActions | undefined {
    return (this.dev as (EufyDevice & { camera?: () => CameraActions | undefined }) | undefined)?.camera?.();
  }

  /**
   * Register the event and snapshot images.
   *
   * Neither producer opens a camera. The Event image reads a push thumbnail the SDK already holds,
   * and the Snapshot image serves the last still a *Take a snapshot* press produced — borrowing that
   * same push thumbnail ONCE, so the tile does not start blank without the two images then moving
   * together on every detection. See lib/snapshot-image.ts.
   */
  private async setupImages(): Promise<void> {
    const camera = this.camera();
    if (!camera) return;

    if (camera.snapshotStored && !this.eventImage) {
      const stored = () => (this.reproThumbnail ? Promise.resolve(this.reproThumbnail) : camera.snapshotStored!());
      this.eventImage = await this.registerImage('event', 'Event', stored);
      // Homey's timer, not the process's, so a wait in flight is cleared when the app stops.
      this.eventWatch = new EventImageWatch({
        read: stored,
        sleep: (ms) => new Promise((resolve) => this.homey.setTimeout(resolve, ms)),
      });
    }
    if (this.canSnapshot(camera) && !this.snapshotImage) {
      // Nothing taken yet. The push thumbnail is free and is a picture of the same camera, which beats
      // an empty tile until the card is run — but it is the EVENT image's picture, so it is borrowed
      // for the first render only. Reading it on every render is what made a detection refresh this
      // tile too, which is not what a snapshot is.
      const source = new SnapshotImageSource({
        taken: () => this.lastStill,
        stored: camera.snapshotStored ? () => camera.snapshotStored!() : undefined,
        unavailable: () => new Error(this.homey.__('error.action_unavailable')),
      });
      this.snapshotImage = await this.registerImage('snapshot', 'Snapshot', () => source.read());
    }
  }

  /**
   * Bring the Event image up to date when a detection arrives.
   *
   * The Event image serves `snapshotStored()` — the latest push thumbnail the SDK retains — and a
   * detection push (motion, a face, a doorbell press) is exactly when that thumbnail changes. Homey
   * only re-reads an image when told to, so without this the Event tile keeps showing the PREVIOUS
   * event's picture until Homey happens to redraw. A detection is also the only event that carries a
   * fresh picture: a battery reading or a guard-mode change does not, so those are left alone.
   *
   * `isDetection` is the same set the generic "Anything was detected" card uses, doorbell press
   * included.
   *
   * The baseline the picture is compared against is {@link beginDetection}'s.
   */
  override async onEufyEvent(event: unknown): Promise<void> {
    const name = (event as { eventName?: string } | undefined)?.eventName;
    const detection = name !== undefined && isDetection(name);
    await super.onEufyEvent(event);
    if (detection) {
      // Not awaited: the settle runs for up to MAX_WAIT_SECONDS, and an event handler that sat there
      // would hold up everything else this event does. Caught all the same — an unhandled rejection
      // is fatal on Homey.
      void this.settleEventImage().catch((err: unknown) => this.error('event image settle', err));
    }
  }

  /**
   * Sample the picture retained as the detection lands, before the Flow trigger fires.
   *
   * A Flow can be asking "has the new picture arrived?" the moment the card fires, and the answer is
   * a comparison against the picture that was retained when the detection landed — so that picture
   * has to be sampled first. See lib/event-image.ts.
   */
  protected override async beginDetection(): Promise<void> {
    await this.eventWatch?.begin();
  }

  /**
   * Refresh the Event image now, and again once the detection's own picture has arrived.
   *
   * The first is immediate, because Homey re-reads an image only when told to. It is usually TOO
   * EARLY: the SDK emits the detection in the same tick it starts downloading the thumbnail, so what is
   * retained at that moment is still the previous event's picture — which {@link refreshEventImage}
   * then skips as already shown. The second refresh is the one that puts the right picture on the
   * tile.
   *
   * The wait is the same one the Flow condition card runs — one mechanism, so what a Flow can ask for
   * and what the tile does on its own cannot drift apart.
   */
  private async settleEventImage(): Promise<void> {
    await this.refreshEventImage();
    const watch = this.eventWatch;
    if (!watch) return;
    if (!(await watch.caughtUp(MAX_WAIT_SECONDS * 1000))) {
      this.log(`no new event thumbnail within ${MAX_WAIT_SECONDS}s of the detection`);
      return;
    }
    await this.refreshEventImage();
  }

  /**
   * Answer "a new Event image has arrived" for a Flow.
   *
   * The card's whole point is the WAIT: a detection trigger fires before its thumbnail exists, so a
   * Flow that attaches the Event image straight after the trigger attaches the previous event's
   * picture. Dropping this card in between holds the Flow until the real one is retained — and then
   * tells Homey the image changed, so the card that sends it re-reads the new bytes rather than
   * whatever Homey had cached.
   *
   * A no is a real answer, not a failure: a detection that brings no thumbnail, and a camera the SDK
   * gave no retained-thumbnail provider at all (so there is no Event image to wait for), both say no
   * and let the Flow take its other branch.
   */
  override async runClientCondition(question: ClientQuestion, values: Record<string, unknown>): Promise<boolean> {
    if (question !== 'eventImage') return super.runClientCondition(question, values);
    const watch = this.eventWatch;
    if (!watch) return false;
    const seconds = waitSecondsFrom(values[WAIT_ARG]);
    const fresh = await watch.caughtUp(seconds * 1000);
    this.log(`event image ${fresh ? 'arrived' : `did not arrive within ${seconds}s`}`);
    if (fresh) await this.refreshEventImage();
    return fresh;
  }

  /**
   * Hold a detection's Flow cards until the detection's own Event image is retained, when
   * {@link EVENT_IMAGE_WAIT_SETTING} is on — the wait the condition card runs. Up to
   * `MAX_WAIT_SECONDS`, then the cards fire with whatever picture is retained: the detection still
   * happened.
   */
  override async awaitTriggerImage(): Promise<void> {
    const watch = this.eventWatch;
    if (this.getSetting(EVENT_IMAGE_WAIT_SETTING) !== true || !watch) return;
    const fresh = await watch.caughtUp(MAX_WAIT_SECONDS * 1000);
    this.log(`detection cards ${fresh ? 'waited for the event image' : `fired without a new event image after ${MAX_WAIT_SECONDS}s`}`);
    if (fresh) await this.refreshEventImage();
  }

  /**
   * Tell Homey the Event image changed, so anything showing it re-reads the new thumbnail — once per
   * picture: a thumbnail Homey was already told about is skipped (see `EventImageWatch.unshown`).
   */
  private async refreshEventImage(): Promise<void> {
    const image = this.eventImage as { update?: () => Promise<void> } | undefined;
    if (!image?.update) return;
    if (this.eventWatch && !(await this.eventWatch.unshown())) return;
    try {
      await image.update();
      // What the picture is, next to memory: a detection's picture is the one step the platform's graph shows.
      const picture = await this.camera()?.snapshotStored?.().catch(() => undefined);
      const size = Buffer.isBuffer(picture) ? jpegSize(picture) : undefined;
      const what = Buffer.isBuffer(picture) ? ` (${picture.length} bytes${size ? `, ${size.width}×${size.height}` : ''})` : '';
      this.eventPicture = { at: Date.now(), what };
      this.log(`event image refreshed on detection${what}${memorySuffix()}`);
    } catch (err) {
      // The thumbnail may not have decoded yet, or the camera may retain none — the next detection or
      // a tile redraw picks it up. Worth a line, not a throw.
      this.log('event image refresh failed', err);
    }
  }

  /**
   * The picture a running reproduction serves in place of the retained push thumbnail. Set only by
   * {@link startEventImageRepro}, which runs only when `env.json` names this device.
   */
  private reproThumbnail?: Buffer;

  private reproStarted = false;

  /**
   * Drive this camera's Event image through simulated detections, when `env.json` asks for it. See
   * lib/event-image-repro.ts.
   *
   * Once per process, after the images exist. The first picture is the retained push thumbnail when
   * there is one, so every round is the size a real one is; the placeholder otherwise. A round mirrors
   * a real detection's order: the watch samples the old picture, the refresh it starts finds nothing
   * new, and the new picture lands {@link REPRO_DOWNLOAD_MS} later, as a download would.
   */
  private startEventImageRepro(): void {
    const config = reproConfigFrom(this.homey.env);
    if (this.reproStarted || !config || !reproTargets(config, this.getName(), this.sn)) return;
    const camera = this.camera();
    const watch = this.eventWatch;
    if (!camera?.snapshotStored || !watch) {
      this.log('[repro] this camera has no Event image to drive');
      return;
    }
    this.reproStarted = true;
    void this.runEventImageRepro(config, () => camera.snapshotStored!(), watch).catch((err: unknown) =>
      this.error('[repro] stopped', err),
    );
  }

  private async runEventImageRepro(
    config: ReproConfig,
    retained: () => Promise<Buffer>,
    watch: EventImageWatch,
  ): Promise<void> {
    const real = await retained().catch(() => undefined);
    const base = real && isBoundedJpeg(real) ? real : PLACEHOLDER_UNAVAILABLE_JPEG;
    this.log(`[repro] base picture: ${base === real ? 'the retained thumbnail' : 'the placeholder'}, ${base.length} bytes`);
    const sleep = (ms: number) => new Promise<void>((resolve) => this.homey.setTimeout(resolve, ms));
    this.reproThumbnail = variantJpeg(base, 0);
    if (config.update) await this.refreshEventImage();
    try {
      await runRepro(config, {
        sleep,
        mark: (line) => this.log(`[repro] ${line}${memorySuffix()}`),
        fire: async (round) => {
          await watch.begin();
          const settled = config.update ? this.settleEventImage() : watch.caughtUp(MAX_WAIT_SECONDS * 1000);
          await sleep(REPRO_DOWNLOAD_MS);
          this.reproThumbnail = variantJpeg(base, round);
          await settled;
        },
      });
    } finally {
      this.reproThumbnail = undefined;
    }
  }

  /** The last still taken, served by the Snapshot image. See {@link runClientAction}. */
  private lastStill?: Buffer;

  /** When {@link lastStill} was taken, in epoch milliseconds. */
  private lastStillAt?: number;

  /**
   * The picture a dashboard shows for this camera, read without opening it.
   *
   * The last still a snapshot produced, else the push thumbnail the SDK retains for the last
   * detection — the same two pictures the Snapshot and Event images serve, and nothing captured for
   * the asking. `undefined` when neither exists or the stored one is not a JPEG of at most
   * {@link WIDGET_STILL_MAX_BYTES}.
   */
  async widgetStill(): Promise<{ jpeg: Buffer; source: 'snapshot' | 'event'; at?: number } | undefined> {
    if (this.lastStill) return { jpeg: this.lastStill, source: 'snapshot', at: this.lastStillAt };
    const stored = await this.camera()?.snapshotStored?.().catch(() => undefined);
    if (!isBoundedJpeg(stored, WIDGET_STILL_MAX_BYTES)) return undefined;
    return { jpeg: stored, source: 'event', at: this.detectedMs };
  }

  /**
   * A token that changes whenever {@link widgetStill} may answer a different picture: a new still, or
   * a new detection while no still has been taken. Comparing it costs nothing, so a dashboard reads
   * the picture itself only when this moves.
   */
  get widgetStillVersion(): string {
    return this.lastStillAt !== undefined ? `snapshot:${this.lastStillAt}` : `event:${this.detectedMs ?? 0}`;
  }

  /** Whether this camera can be asked for a fresh still at all — the condition its Snapshot image has. */
  get canTakeSnapshot(): boolean {
    const camera = this.camera();
    return camera !== undefined && this.canSnapshot(camera);
  }

  /**
   * Take a snapshot, on demand.
   *
   * Both surfaces land here — the tile's button and the Flow card — so neither can drift from the
   * other. It captures, keeps the still, and tells Homey the image changed so anything showing it
   * re-reads, which is the only time a camera is opened for a still. On Homey Cloud, which spawns no
   * decoder, it refuses at once rather than opening a camera for a still that cannot be decoded.
   */
  override async runClientAction(method: 'reboot' | 'snapshot'): Promise<void> {
    if (method !== 'snapshot') return super.runClientAction(method);
    if (isCloud(this.homey)) throw new Error(this.homey.__('error.action_unavailable'));
    this.lastStill = await this.takeSnapshot();
    this.lastStillAt = Date.now();
    await (this.snapshotImage as { update?: () => Promise<void> } | undefined)?.update?.();
    this.log(`snapshot taken (${this.lastStill.length} bytes)`);
  }

  /**
   * Whether a still can be produced for this device at all.
   *
   * Only whether the camera can deliver frames. A memory gate stood here and is gone: the decode now
   * happens in an `ffmpeg` child the platform does not charge this app for, so a capture costs about a
   * megabyte of this process (docs/investigations/in-process-decoders.md). What the gate could actually
   * read was a cgroup, on a host whose kill is a userspace watchdog reading `mem.rss` — and on the
   * reference Homey Pro it could read nothing at all, so it refused every camera rather than measuring
   * anything.
   *
   * Never on Homey Cloud: the decode is an `ffmpeg` child, and Cloud spawns nothing.
   */
  private canSnapshot(camera: CameraActions): boolean {
    if (isCloud(this.homey)) return false;
    // Either route will do. A camera with a published RTSP stream can be captured off it without the
    // SDK binding `live` at all, so gating the image on `live` alone would hide a picture this app
    // can produce.
    return Boolean(camera.live) || this.publishedRtspUrl() !== undefined;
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

  /** The last picture a detection brought in, for {@link mediaActivity}. */
  private eventPicture?: { at: number; what: string };

  /** What this camera is doing with pictures or video, or did in the last minute; `undefined` for nothing. */
  mediaActivity(now = Date.now()): string | undefined {
    const ago = (at: number | undefined): string | undefined =>
      at !== undefined && now - at < 60_000 ? `${Math.round((now - at) / 1000)} s ago` : undefined;
    const still = ago(this.lastStillAt);
    const event = ago(this.eventPicture?.at);
    const doing = [
      this.watched && 'live view',
      this.capturing ? 'taking a snapshot' : still && `snapshot ${still}`,
      event && `event picture ${event}${this.eventPicture?.what}`,
    ].filter(Boolean);
    return doing.length ? `${this.getName()} ${doing.join(' + ')}` : undefined;
  }

  private async capture(): Promise<Buffer> {
    // The cheap route FIRST, and before any gate on the P2P one. It costs this process nothing — the
    // frames go station → child, never through here — wakes nothing, and is the only capture that does
    // not move the memory figure at all. It is also the answer for a camera the SDK gave no `live` at
    // all, and for one whose codec the P2P path refused: neither is a reason to have no picture when
    // the station is already serving one.
    const viaRtsp = await this.captureOverRtsp();
    if (viaRtsp) return viaRtsp;

    // Not serving yet — so ASK, exactly as a viewer opening the tile asks. Publishing costs one param
    // write and gets the still off the same cheap route above; the P2P pull below is what costs this
    // process a media session, so a camera this app can publish is one it should publish for.
    const viaPublished = await this.capturePublishing();
    if (viaPublished) return viaPublished;

    const camera = this.camera();
    if (!camera?.live || this.refused) throw new Error(this.homey.__('error.action_unavailable'));
    // No decoder is a fact about this MOMENT — a download that failed is tried again next time — so it
    // must not reach the `refused` latch below, nor wake a camera whose frames nothing can decode.
    if (!(await resolveFfmpeg((message) => this.log(message)))) throw new Error(this.homey.__('error.action_unavailable'));

    // Memory on open and close, as every media path here does — and this one earns it: on a host with a
    // hard limit, this is the first thing anyone will want after an unexplained restart. Read it as the
    // MAIN THREAD's share, not the capture's: the decode happens in a child with its own memory, and
    // `rssMb` is the only field here that covers both.
    const before = memory();
    try {
      const still = await captureStill(() => camera.live!(), undefined, (message) => this.log(message));
      const after = memory();
      this.log(
        `snapshot decoded in-process: ${still.width}×${still.height}, ` +
          `memory ${before.heapMb + before.externalMb} → ${after.heapMb + after.externalMb} MB` +
          (after.rssMb === undefined ? '' : ` (rss ${before.rssMb ?? '?'} → ${after.rssMb} MB)`),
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

  /** Whether the Event image has caught up with the last detection. See lib/event-image.ts. */
  private eventWatch?: EventImageWatch;

  /**
   * Create a Homey image backed by a Buffer producer, and attach it to this device.
   *
   * The producer is wrapped in a {@link LastGoodImage}, so a render whose capture fails serves the last
   * good picture — or a "No image" placeholder if none — rather than a broken image. Homey calls the
   * stream on every render, so the wrapper's cache is shared across them.
   */
  private async registerImage(id: string, title: string, produce: () => Promise<unknown>): Promise<unknown> {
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
   * Publish a value, and stop serving a camera that has just been switched off.
   *
   * Refusing to START a publication (see {@link switchedOff}) leaves the other half: a camera switched
   * off WHILE it is being watched keeps encoding until the idle window closes it, which is a minute of
   * a battery camera doing the one thing the person just said to stop. The switch this app turned on
   * is its to turn off, so it does.
   *
   * On the TRANSITION only. `publish` runs for every reported value, so acting on the level would
   * withdraw again on each refresh and fill the log with it; `release()` is idempotent, but silence is
   * the point. A publication the app did NOT turn on is still never withdrawn — `release` decides that,
   * not this.
   */
  override async publish(id: string, binding: Binding, raw: unknown): Promise<void> {
    const before = this.getCapabilityValue(id);
    await super.publish(id, binding, raw);
    if (id !== 'onoff' || before === false || this.getCapabilityValue('onoff') !== false) return;
    if (this.publication) {
      this.log('the camera was switched off; withdrawing its RTSP publication');
      await this.publication.release().catch((err: unknown) => this.error('could not withdraw on switch-off', err));
    }
    // The local path's equivalent. Refusing to OPEN it covers the viewer who arrives while the camera
    // is off; this covers the one already watching, whose P2P pull would otherwise run until they
    // closed the tile. Both halves, or the guard only holds for whoever was not already looking.
    if (this.localUrl) {
      this.liveHost()?.stopFeed(this.localUrl, 'the camera was switched off');
    }
  }

  /**
   * Which placeholder a camera image should fall back to, by WHY there is nothing to show.
   *
   * Camera switched off → "camera off"; device unreachable → "camera offline"; otherwise → "no image".
   * The same three the sibling SDK consumer ships, selected from state this device already tracks
   * (`onoff` and Homey availability) rather than a snapshot mode.
   */
  private placeholderFor(): Buffer {
    if (this.switchedOff()) return PLACEHOLDER_DISABLED_JPEG;
    if (!this.getAvailable()) return PLACEHOLDER_OFFLINE_JPEG;
    return PLACEHOLDER_UNAVAILABLE_JPEG;
  }

  /**
   * Whether the person has switched this camera OFF (`onoff`, the camera's own power).
   *
   * The one question every path that would otherwise reach for the device has to ask first. A camera
   * that is off has no picture to give, so opening it produces nothing a viewer can watch and — on a
   * battery camera — wakes it over P2P to find that out. Homey's own answer to "what does the tile
   * show" already worked this way for the still image; live video did not, and published the camera
   * anyway.
   *
   * `false` only. A camera with no power switch has no `onoff`, and is treated as on.
   *
   * Nor where the SDK lists `camera.enabled` in `unreflectedMembers` (see {@link untrustedRead}): there
   * `onoff` holds the last write from Homey, not the camera's state, so a camera switched back on in the
   * eufy app, or by its guard mode, would stay refused here indefinitely. The SDK serves media pulls on
   * those cameras whatever that reading says, and this follows it.
   */
  private switchedOff(): boolean {
    return this.hasCapability('onoff') && !this.untrustedRead('onoff') && this.getCapabilityValue('onoff') === false;
  }

  /** Whether {@link logReportedState} has run: the record is a cloud read, and one line a run is enough. */
  private reportedStateLogged = false;

  /**
   * Log what this camera's cloud record reports, the first time a viewer is refused because it reads
   * as switched off.
   *
   * "Off" is the SDK's reading of the record, and a camera refused here while it is on in the eufy app
   * is one whose record says something that reading does not expect. The line carries the record's
   * short numbers and booleans only — see lib/reported-scalars.
   */
  private async logReportedState(): Promise<void> {
    if (this.reportedStateLogged) return;
    this.reportedStateLogged = true;
    try {
      const devices = await this.eufyApp.client?.getDevices();
      const self = devices?.find((d) => d.sn === this.sn);
      this.log(`live: refused as switched off; the record reports ${reportedScalars(self?.raw) || 'no scalar values'}`);
    } catch (err) {
      this.error('could not read the record behind a switched-off camera', err);
    }
  }

  /** Which path the registered live video uses, or `undefined` before one is registered. */
  private videoPath?: VideoPath;

  /** This camera's RTSP publication, while one is registered. See lib/rtsp-video.ts. */
  private publication?: RtspPublication;

  /**
   * A publication this app withdrew, at start for one left on by a previous run or when live video was
   * turned off, until live video adopts it as {@link publication}. One object for both, so its
   * ownership and withdraw time carry over.
   */
  private reclaimed?: RtspPublication;

  /**
   * Whether this run has looked for a leftover already. Once per process, found or not: a later
   * `connect` (a re-login) finds the store set by this run's own publication, which a reclaim would
   * withdraw under a viewer. The retry schedule and the next restart
   * carry an unconfirmed withdraw from here.
   */
  private reclaimAttempted = false;

  /** The loopback relay Homey's player is pointed at, which is how a viewer is seen. See lib/rtsp-relay.ts. */
  private readonly rtspRelay = new RtspRelay({
    log: (...args: unknown[]) => this.log(...args),
    onStationEnded: (why) => void this.streamEnded(why),
  });

  /** The relay's stream as plain H.264 or H.265, which is what Homey's player reads. See lib/raw-video.ts. */
  private readonly rawVideo = new RawVideo((...args: unknown[]) => this.log(...args), undefined, (codec) => void this.matchDemuxer(codec));

  /** Whether somebody is watching: a player is held through a restart, when no connection to the relay is open. */
  private get watched(): boolean {
    return this.rtspRelay.watching || this.rawVideo.watching;
  }

  private async closeStream(): Promise<void> {
    await this.rawVideo.close();
    await this.rtspRelay.close();
  }

  /** Set while {@link endView} runs, so the reports of one ending end the view once. */
  private endingView = false;

  /** Set while {@link restartStream} runs, so the reports of one ending restart the stream once. */
  private restarting = false;

  /** When the stream was last published again by {@link restartStream}. */
  private restartedAt = 0;

  /**
   * Switch {@link LIVE_VIDEO_RESTART_SETTING} on, once, for a camera with no battery.
   *
   * The limit a station puts on a stream protects a battery, and a camera on mains has none to
   * protect: ending its view there only freezes the picture of someone still watching. `measure_battery`
   * is the SDK's own word on whether this unit has a cell, and it is read after the base has let the
   * capability set settle. Remembered in the store, so switching the setting off afterwards holds.
   */
  private async defaultStreamRestart(): Promise<void> {
    const present = this.getSettings() as Record<string, unknown>;
    if (!(LIVE_VIDEO_RESTART_SETTING in present)) return;
    const defaulted = this.getStoreValue(LIVE_VIDEO_RESTART_DEFAULTED) === true;
    if (!restartDefaultsOn({ battery: this.hasCapability('measure_battery'), defaulted })) return;
    try {
      if (present[LIVE_VIDEO_RESTART_SETTING] !== true) {
        await this.setSettings({ [LIVE_VIDEO_RESTART_SETTING]: true });
        this.log('this camera has no battery; live video now restarts past the camera\'s limit by default (its settings)');
      }
      await this.setStoreValue(LIVE_VIDEO_RESTART_DEFAULTED, true);
    } catch (err) {
      this.error('could not default live video to restarting past the camera\'s limit', err);
    }
  }

  /**
   * The camera ended the stream: publish it again while a viewer is still connected and the device's
   * {@link LIVE_VIDEO_RESTART_SETTING} is on, or end the view.
   *
   * A connected viewer is the player still holding the stream open, which is how a viewer watching
   * past the camera's time limit looks. A stall is the earliest sign of that limit, before the player
   * has noticed; on its own it only restarts, and never ends a view, since a stream that resumes on its
   * own looks the same until then. A stream the camera ends again within
   * {@link RESTART_SPACING_MS} of being published again is not restarted a second time: a camera that
   * will not serve its stream again would otherwise be published in a loop. A stall inside that spacing
   * is left for the relay's next report of it, which restarts once the spacing has passed — dropped for
   * good, the viewer sat on a dead stream until the player gave up, 4.5 minutes in a user's report.
   *
   * A stall of a publication this app does not own is left alone: it cannot be withdrawn here, and the
   * ending stream still answers for a while, so a restart would connect to that one. The station's `404` restarts it.
   */
  private async streamEnded(why: StationEnd): Promise<void> {
    if (this.endingView || this.restarting) return;
    if (why === 'stream-stalled' && !this.publication?.isOwned) return;
    if (
      this.getSetting(LIVE_VIDEO_RESTART_SETTING) === true &&
      this.publication &&
      this.watched &&
      Date.now() - this.restartedAt > RESTART_SPACING_MS
    ) {
      await this.restartStream(why);
      return;
    }
    if (why === 'stream-stalled') return;
    await this.endView(why);
  }

  /**
   * Withdraw the publication and publish it again, then point the relay at the new URL.
   *
   * eufy cameras end a live stream after about five minutes to save battery, and serve the path again
   * only once published again — under new credentials. The relay keeps its address and authenticates
   * with the new credentials itself, so the player's reconnect gets the restarted stream without asking
   * for a new URL. The relay drops the connections to the ended stream at once and holds the player's
   * reconnect until the new stream serves, so the player reconnects once rather than being turned away
   * while the camera republishes.
   */
  private async restartStream(why: StationEnd): Promise<void> {
    const publication = this.publication;
    if (!publication) return;
    this.restarting = true;
    this.restartedAt = Date.now();
    try {
      const what =
        why === 'stream-ended' ? 'ended its stream' : why === 'stream-stalled' ? 'stopped sending its stream' : 'stopped serving its stream';
      this.log(`[rtsp] the camera ${what} with a viewer still connected; publishing it again`);
      this.rtspRelay.hold();
      await publication.release();
      const url = await publication.url();
      // Live video was turned off, or set up anew, while the camera was being published again.
      if (this.publication !== publication) return await publication.release();
      if (!url) {
        await this.endView(why);
        return;
      }
      await this.rtspRelay.serve(url);
      this.log('[rtsp] published again; held viewers are connected to it');
    } catch (err) {
      this.error('could not publish the stream again', err);
      await this.endView(why);
    } finally {
      this.restarting = false;
    }
  }

  /**
   * End a view the camera ended with nobody connected: close the relay, then withdraw the publication.
   *
   * Homey's player does not ask for a new URL on its own; it reconnects to the address it has, and
   * every reconnect is answered `404` for as long as the relay forwards it to a stream that is not
   * served. Closing the relay refuses those reconnects outright, and withdrawing ends the publication
   * now rather than at its idle window. Opening the camera again asks the URL listener, which
   * publishes and serves on a fresh relay port, as on any first view.
   */
  private async endView(why: StationEnd): Promise<void> {
    if (this.endingView) return;
    this.endingView = true;
    try {
      this.log(
        why === 'stream-ended'
          ? '[rtsp] the camera ended its stream; closing the relay and withdrawing until the next view'
          : '[rtsp] the camera is not serving its stream; closing the relay and withdrawing until the next view',
      );
      await this.closeStream();
      await this.publication?.release().catch((err: unknown) => this.error('could not withdraw an ended stream', err));
    } finally {
      this.endingView = false;
    }
  }

  /**
   * Collapses the live-video failure a viewer meets on every request. Homey's player asks for the URL
   * again on each retry, often twice at once, so one RTSP path that will not answer is otherwise the
   * same error every few seconds for as long as the tile stays open. See lib/log-repeat.ts.
   */
  private readonly liveRepeats = new RepeatFilter();

  /** The URL this camera is relayed on, on loopback ({@link playUrl} is what a viewer gets), while the local path is registered. */
  private localUrl?: string;

  /** The raw demuxer live video is registered with, and what answers its URL. */
  private demuxer?: 'h264' | 'h265';
  private urlListener?: () => Promise<{ url: string }>;

  /** The registered handle, kept so a path being replaced can be freed. */
  private video?: VideoHandle;

  /** The one RTSP→local switch attempt, shared by every viewer that arrives during it. */
  private switching?: Promise<boolean>;

  /**
   * Register live video, preferring eufy's own RTSP server.
   *
   * RTSP first, and by a long way: Homey's player pulls straight from the station, so the video never
   * enters this process — no P2P session here, no muxer, no rolling window of 1080p fragments on a
   * memory-constrained Homey. Where it cannot be registered — a camera that does not report the
   * publish switch, a station that refuses TCP 554, or an address this app cannot confirm — the local
   * egress is tried instead, and a camera that gets neither has no live tile.
   *
   * **Registering is not streaming, on either path.** What is registered is a URL listener; the
   * station is asked to publish, or the P2P pull is opened, when a viewer actually opens the tile.
   * The log lines below say what was OFFERED to Homey, and are silent afterwards — a camera nobody
   * watches costs nothing and prints nothing.
   *
   * ONCE per device. `connect()` runs again on every re-login and on every `reconnectDevices`, and
   * without this each pass built another video handle and registered another URL listener against the
   * same device — handles nothing ever released, accumulating for as long as the app stayed up.
   *
   * Nothing on Homey Cloud. RTSP names the station's LAN address, which Athom's datacenter has no route
   * to. The local relay's loopback URL is opened by the viewer's own app there, not by a proxy on the
   * Homey, so it never reaches the stream — measured: the player failed with "unable to open the MRL
   * 'http://127.0.0.1:…'". An HLS playlist served from a public app API route did not play either.
   * Streaming WebRTC from the app itself is deliberately not offered: it costs this process an
   * encrypted stream per viewer and carries every viewed camera through the datacenter.
   */
  private async setupVideo(): Promise<void> {
    if (this.videoPath) return;
    if (isCloud(this.homey)) {
      this.log('Homey Cloud: live video is not offered; nothing registered');
      await this.recordVideoStatus(
        "Not available on Homey Cloud. The app runs in Athom's datacenter, which has no route to the" +
          " station's video. Snapshots are unavailable too; the Event image still works.",
      );
      return;
    }
    if (this.liveVideo() === 'off') {
      this.log('live video is off for this camera (its Live video control); nothing registered');
      await this.recordVideoStatus('Off — no live video is registered for this camera.');
      return;
    }
    const videos = (this.homey as unknown as { videos?: ManagerVideos }).videos;
    // TWO different facts, and they used to share one sentence — which is why a report of "no live
    // stream" could not be answered from a log. `homey.videos` missing means this firmware has no video
    // API at all; the latch means the API is here and THIS HOMEY refused to use it. The first is a
    // version problem, the second a model one, and only one of them has a remedy.
    if (!videos) {
      this.log(`this firmware has no video API at all (${this.hostDescription()}); live stream not registered`);
      await this.recordVideoStatus(this.unsupportedHostStatus());
      return;
    }
    if (EufyCameraDevice.videoUnsupported) {
      this.log(`this Homey refused to register video (${this.hostDescription()}); live stream not registered`);
      await this.recordVideoStatus(this.unsupportedHostStatus());
      return;
    }

    // `relay` is for a station whose RTSP is there but unreliable: it is never published at all.
    const relayFirst = this.liveVideo() === 'relay' || (this.liveVideo() === 'local' && this.rtspNotServed());
    if (!relayFirst && (await this.setupRtspVideo(videos))) {
      await this.recordVideoStatus("Registered: the camera's own RTSP, passed on to Homey by this app.");
      return;
    }
    // Both paths go through the same `createVideo*`, so a host that refused one refuses the other:
    // trying the local egress here would register nothing and blame the camera for it.
    if (EufyCameraDevice.videoUnsupported) {
      await this.recordVideoStatus(this.unsupportedHostStatus());
      return;
    }
    if (await this.setupLocalVideo(videos)) return;
    this.log('neither RTSP nor a local URL could be registered on this camera; no live video');
    await this.recordVideoStatus(
      'Not registered: this camera has no usable RTSP, and relaying through the app is not enabled for it.',
    );
  }

  /**
   * What to show when the HOST is the reason there is no live picture.
   *
   * Worth its own sentence in the settings rather than only in the log, because a control that cannot
   * work is a control someone will keep trying. Homey exposes no way to HIDE a driver setting — the
   * manifest has no `hidden` key and `Device` has no runtime visibility method — so the honest
   * alternative is to leave the control where it is and say, next to it, that this Homey cannot use it.
   */
  private unsupportedHostStatus(): string {
    return (
      'Not available on this Homey. Live video needs a Homey Pro 2023 or newer or a Homey Pro mini;' +
      ` this one reports ${this.hostDescription()}. Snapshots and detections are unaffected.`
    );
  }

  /**
   * Put the live-video outcome on the device's own settings page.
   *
   * The one place someone looks when a tile has no picture, and until now the answer was only in the
   * app log. Written on every `connect()` but only when it CHANGES, like the identity rows: a settings
   * write per reconnect is churn for a value that moves when the host or the camera does.
   *
   * A driver that declares no such row is skipped rather than written blind — `setSettings` on an
   * undeclared key throws, and only the camera and doorbell tiles have live video at all.
   */
  private async recordVideoStatus(status: string): Promise<void> {
    const present = this.getSettings() as Record<string, unknown>;
    if (!(LIVE_VIDEO_STATUS in present) || present[LIVE_VIDEO_STATUS] === status) return;
    await this.setSettings({ [LIVE_VIDEO_STATUS]: status }).catch((err: unknown) =>
      this.error('could not record the live video status in this camera\'s settings', err),
    );
  }

  /**
   * Whether this HOMEY refuses to register video at all — see {@link isVideoUnsupported}.
   *
   * Per host, not per camera, so it is held for the process and shared by every camera in it: the
   * refusal is the same for all of them, and a four-camera install that asked separately answered
   * with four stack traces and then told each camera, wrongly, that its own RTSP was the problem.
   */
  private static videoUnsupported = false;

  /**
   * This Homey, as far as a log line needs it.
   *
   * Both no-video paths print it, because the host is the answer in most cases and asking someone which
   * Homey they own is a round trip that the log can spend one clause on instead. `platformVersion` is
   * the generation (a Homey Pro 2023 answers 2), not the firmware, which is the distinction that
   * decides whether the video API exists at all.
   */
  private hostDescription(): string {
    const host = this.homey as unknown as { platform?: string; platformVersion?: number; version?: string };
    return [
      `platform ${host.platform ?? 'local (unreported)'}`,
      `generation ${host.platformVersion ?? 'unreported'}`,
      `firmware ${host.version ?? 'unreported'}`,
    ].join(', ');
  }

  /**
   * What this camera's owner asked live video to do.
   *
   * `off` is a real answer, not an absence: RTSP costs this app no memory, but registering it still
   * publishes the camera at play time, which wakes it, spends its battery and takes the station's one
   * serving slot. A camera nobody watches should be asked for none of that.
   *
   * A camera with no preference installed — nothing gates it on but `rtsp()` or `camera()`, so this
   * is a device that has neither — reads as the default, which registers nothing anyway.
   */
  private liveVideo(): LiveVideo {
    return liveVideoFrom(this.getSetting(LIVE_VIDEO_SETTING));
  }

  /**
   * Re-decide live video when the setting moves, rather than at the next restart.
   *
   * A control that only takes effect after a reinstall reads as one that does nothing. Turning live
   * video OFF also withdraws whatever publication this app holds, so the choice takes effect on the
   * camera and not just on the tile.
   *
   * Scheduled for the next tick rather than awaited: Homey is waiting on this handler to decide
   * whether to keep the value the person just set, and tearing a stream down and rebuilding it can
   * take as long as a camera takes to wake. The choice is recorded either way.
   *
   * `changedKeys` is what Homey says actually moved, so a save that only touched another row — or
   * one that re-saved this row at the value it already had — does not tear a live stream down.
   */
  override async onSettings({ changedKeys }: { changedKeys: readonly string[] }): Promise<void> {
    if (!changedKeys.includes(LIVE_VIDEO_SETTING)) return;
    await this.unsetStoreValue(RTSP_NOT_SERVED);
    this.homey.setTimeout(() => {
      void this.reworkVideo();
    }, 0);
  }

  /** TEST BRANCH: whether this process has scheduled its trial. */
  private trialScheduled = false;

  /** TEST BRANCH: finish an interrupted trial now, or start this camera's trial shortly. Once per process. */
  private scheduleTrial(): void {
    if (this.trialScheduled) return;
    this.trialScheduled = true;
    const marker = this.getStoreValue(RTSP_TRIAL_MARKER) as TrialMarker | null | undefined;
    if (marker) {
      void this.finishTrial(marker);
      return;
    }
    const model = this.dev?.model ?? 'unknown model';
    if (process.env.DEBUG !== '1') {
      if (model !== RTSP_TRIAL_MODEL) return;
      if (this.getStoreValue(RTSP_TRIAL_VERSION) === this.homey.manifest.version) {
        this.log('[rtsp-trial] already tested with this app version');
        return;
      }
    }
    this.log(`[rtsp-trial] ${model}: starts in ${RTSP_TRIAL_DELAY_MS / 1000} seconds`);
    this.homey.setTimeout(() => void this.trial(), RTSP_TRIAL_DELAY_MS);
  }

  /**
   * TEST BRANCH: run lib/rtsp-trial.ts and log its result.
   *
   * The version is stored before the run, so a run that takes the app down is not repeated at every
   * start, and dropped again when the camera was never reached.
   */
  private async trial(): Promise<void> {
    try {
      if (this.rtsp()) return this.log('[rtsp-trial] skipped: this camera reports RTSP itself');
      if (this.switchedOff()) return this.log('[rtsp-trial] skipped: the camera is switched off');
      const ports = await this.trialPorts();
      if (!ports) return this.log('[rtsp-trial] skipped: not signed in, or the camera is behind a HomeBase');
      this.log(`[rtsp-trial] starting on a ${this.dev?.model ?? 'unknown model'}`);
      await this.setStoreValue(RTSP_TRIAL_VERSION, this.homey.manifest.version);
      const result = await runTrial(ports);
      if (result.outcome.kind === 'not-sent') await this.unsetStoreValue(RTSP_TRIAL_VERSION);
      this.log(`[rtsp-trial] RESULT: ${trialSummary(result)}`);
    } catch (err) {
      this.error('[rtsp-trial] could not run', err);
    }
  }

  /** TEST BRANCH: switch off what a trial left on when the app stopped during it. */
  private async finishTrial(marker: TrialMarker): Promise<void> {
    try {
      const ports = await this.trialPorts();
      if (!ports) return;
      const off = await recoverTrial(ports, marker);
      this.log(`[rtsp-trial] an earlier test was interrupted; switching off: ${off.kind}`);
    } catch (err) {
      this.error('[rtsp-trial] could not finish an earlier test', err);
    }
  }

  /**
   * TEST BRANCH: what lib/rtsp-trial.ts needs of this camera, or `undefined` when it cannot be tested.
   *
   * Standalone cameras only: behind a HomeBase the command goes to a station that serves other cameras.
   * The account ids are the ones the SDK sends the switch and the login with.
   */
  private async trialPorts(): Promise<RtspTrialPorts | undefined> {
    const client = this.eufyApp.client;
    const own = client?.api.auth?.userId;
    if (!client || !own || ownsItsSession(client, this.sn) !== true) return undefined;
    const record = (await this.eufyApp.accountDevices())?.find((d) => d.sn === this.sn);
    if (!record) return undefined;
    const member = (record.raw as { member?: Record<string, unknown> } | undefined)?.member;
    const admin = member?.admin_user_id;
    const account =
      typeof admin === 'string' && admin && member?.member_type !== 2 && member?.member_user_id === own ? admin : own;
    const channel = isStationSerial(this.sn) ? 255 : (record.channel ?? 0);
    const binary = await resolveFfmpeg((message) => this.log(message));
    const host = freshestLanIp(record.raw);
    /** Sixteen characters with a digit and both cases, as the vendor app makes them. */
    const secret = (): string => `aB1${randomBytes(7).toString('hex').slice(1)}`;
    const login = {
      accountId: typeof admin === 'string' && admin ? admin : own,
      username: secret(),
      password: secret(),
    };
    return {
      channel,
      login,
      ...(host ? { host } : {}),
      probe: async (address, path) => {
        let why: string | undefined;
        const status = await describeStatus(address, path, {
          credentials: { username: login.username, password: login.password },
          failure: (reason) => (why = reason),
        });
        return { status, why };
      },
      body: (on) => buildDirectBinaryBody(on ? 1 : 0, account, channel),
      session: async () => {
        const current = this.eufyApp.client ?? client;
        await current.connectStation(this.sn);
        const session = current.getP2pSessions().get(this.sn);
        if (!session) throw new Error('no P2P session');
        return session;
      },
      remember: (marker) =>
        marker ? this.setStoreValue(RTSP_TRIAL_MARKER, marker) : this.unsetStoreValue(RTSP_TRIAL_MARKER),
      describe: async (url) => {
        const u = new URL(url);
        return describeStatus(u.hostname, `${u.pathname}${u.search}`, {
          port: u.port ? Number(u.port) : undefined,
          credentials: { username: decodeURIComponent(u.username), password: decodeURIComponent(u.password) },
        });
      },
      picture: async (url) => {
        if (!binary) return 'no-decoder';
        const still = await grabStill(binary, url, MAX_DIMENSION, (message) => this.log(message));
        return still ? { width: still.width, height: still.height } : 'failed';
      },
      wait: (ms) => new Promise((resolve) => this.homey.setTimeout(resolve, ms)),
      log: (message) => this.log(`[rtsp-trial] ${message}`),
    };
  }

  /** Drop whatever live video is registered and choose again from scratch. */
  private async reworkVideo(): Promise<void> {
    const videos = (this.homey as unknown as { videos?: ManagerVideos }).videos;
    const previous = this.video;
    this.video = undefined;
    this.videoPath = undefined;
    this.switching = undefined;
    // The viewers first: a stream that ends with one still connected is published again.
    await this.closeStream();
    const publication = this.publication;
    this.publication = undefined;
    // Kept for when live video comes back: a new one reads the camera's late "published" as somebody else's.
    this.reclaimed = publication ?? this.reclaimed;
    await publication?.release().catch(() => undefined);
    // Someone turning live video off and on wants a new try now, not after the wait a failure left.
    this.reclaimed?.clearBackOff();
    this.unpublishLocal();
    if (previous && videos?.unregisterVideo) {
      await videos.unregisterVideo(previous).catch((err: unknown) =>
        this.error('could not free the previous video handle', err),
      );
    }
    await this.setupVideo();
  }

  /**
   * Serve the P2P stream ourselves, for a camera whose station will not.
   *
   * The fallback, and only ever the fallback: a HomeBase 3 on older firmware refuses TCP 554, so those
   * cameras have no live tile at all and `camera().live()` is the only other source of frames. `lib/live-egress.ts`
   * turns them into a URL on this Homey serving the camera's own Annex-B, registered with the raw `demuxer`
   * for its codec. That demuxer is fixed before any frame arrives while the codec is the camera's —
   * H.264 behind a HomeBase 3, H.265 behind a HomeBase S1 Pro — so the registration uses the codec this
   * camera last streamed ({@link LIVE_CODEC}) and {@link matchDemuxer} corrects it from the frames.
   *
   * Unlike the RTSP path this one puts the app IN the media path, which is why the egress is lazy,
   * shared and lossy rather than a buffer. An app MAY listen on a loopback port — measured — but
   * whether Homey's frontend pulls one is still open. Every failure mode logs, and a camera that
   * cannot get this simply keeps the no-live-video it already had.
   *
   * Registering costs a loopback socket and nothing else: `publish()` stores the thunk that opens the
   * camera and hands back a URL, and `lib/live-egress.ts` calls it on the first HTTP request, not
   * here.
   */
  private async setupLocalVideo(videos: ManagerVideos): Promise<boolean> {
    const choice = this.liveVideo();
    if (choice === 'rtsp' && !this.rtspUnswitchable()) {
      this.log(
        'this camera has no RTSP, and relaying through the app is not enabled for it (its Live video control)',
      );
      return false;
    }
    if (choice === 'rtsp') this.log('its station cannot switch RTSP on; relaying through the app instead');
    const camera = this.camera();
    if (!camera?.live) {
      this.log('this camera has no live source; no live video registered');
      return false;
    }
    if (!videos.createVideoOther) {
      this.log('this Homey offers no non-RTSP video registration; no live video registered');
      return false;
    }
    try {
      const egress = (this.homey.app as unknown as { liveEgress?: LiveEgress }).liveEgress;
      if (!egress) {
        this.log('the app holds no live egress; no live video registered');
        return false;
      }
      // Runs when a viewer arrives, not here, so this is the moment the camera would be opened — and
      // the same rule applies as on the RTSP path: an off camera is not opened.
      const allowed = (): void => {
        if (!this.switchedOff()) return;
        void this.logReportedState();
        throw new Error(this.homey.__('error.camera_off'));
      };
      const open = (): Promise<LiveSource> => camera.live!() as Promise<LiveSource>;
      const onCodec = (codec: string): void => void this.matchDemuxer(codec);
      const url = await egress.publish(() => {
        allowed();
        return open();
      }, onCodec);
      const demuxer = demuxerFor(this.getStoreValue(LIVE_CODEC)) ?? DEFAULT_DEMUXER;
      const video = await videos.createVideoOther({ demuxer });
      const listener = async (): Promise<{ url: string }> => ({ url: await this.playUrl(url) });
      video.registerVideoUrlListener(listener);
      await this.registerVideo(video);
      this.video = video;
      this.videoPath = 'local';
      this.localUrl = url;
      this.demuxer = demuxer;
      this.urlListener = listener;
      this.log(`live video registered on a local URL (${url.replace(/[^/]+$/, '…')}); the P2P pull opens when a viewer does`);
      await this.recordVideoStatus(
        choice === 'relay'
          ? 'Registered: relayed through this app, as chosen.'
          : 'Registered: relayed through this app, because RTSP could not be used.',
      );
      return true;
    } catch (err) {
      if (this.noteVideoUnsupported(err)) return false;
      this.error('[live] local video registration failed', err);
      return false;
    }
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
    if (!videos.createVideoOther) {
      this.log('this Homey offers no non-RTSP video registration');
      return false;
    }
    // No proof, no memory: the accessor IS the device's own evidence (a device advertises the
    // publish switch or does not get it), and everything else — the address, the served path — is
    // resolved fresh from the device and its station at play time. What worked or failed last week
    // is not stored anywhere; the devices are asked again.
    try {
      const publication = this.reclaimed ?? (await this.publicationFor(rtsp));
      this.reclaimed = undefined;
      // REGISTERED, not handed out. The URL below is a LAN address, and a LAN address given straight
      // to a client only works for a client on that LAN. Registering it means Homey's own go2rtc —
      // which runs inside the customer's home — pulls it locally and relays it out, so the viewer can
      // be anywhere. Turning this into "surface the URL" would remove remote viewing without touching
      // a line that mentions it. See docs/plan/04-media.md.
      const demuxer = demuxerFor(this.getStoreValue(LIVE_CODEC)) ?? 'h264';
      const video = await videos.createVideoOther({ demuxer });
      const listener = async (): Promise<{ url: string }> => {
        // Before `url()`, not inside it, because "off" and "RTSP is dead here" need different answers.
        // `url()` answering nothing means this camera cannot serve RTSP at all, which retires the path
        // for the session (`switchToLocalVideo`). Being switched off is neither permanent nor a fact
        // about the transport, so it must not be read as one — the viewer is told why, and the next
        // viewer after the camera is switched on again gets the ordinary RTSP path.
        if (this.switchedOff()) {
          this.log('live: the camera is switched off; not publishing it');
          void this.logReportedState();
          throw new Error(this.homey.__('error.camera_off'));
        }
        const url = await publication.url();
        if (!url) {
          const line = this.liveRepeats.admit(
            publication.accountRefused
              ? "eufy refused to switch this camera's RTSP on for the account this app is signed in with"
              : 'RTSP is not answering on this camera (no station address, no served path, or nothing listening)',
          );
          if (line) this.error(line);
          const moved = await this.switchToLocalVideo();
          // Kept across restarts, or the first viewer after each one waits for RTSP again. Not for a refused
          // account, which fails at once, an unreachable camera, or one that has served before.
          if (moved && !publication.accountRefused && this.getAvailable() && !this.publishedRtspUrl()) {
            await this.setStoreValue(RTSP_NOT_SERVED, this.homey.manifest.version).catch((err: unknown) =>
              this.error('could not record that this camera does not serve RTSP', err),
            );
          }
          throw new Error(this.homey.__(publication.accountRefused ? 'error.rtsp_refused' : 'error.unreachable'));
        }
        void this.publishRtspUrl(url);
        // Homey gets the RELAY's address, so its connection — the only sign of a viewer — is one this
        // app can count. A relay that cannot listen falls back to the station's own URL.
        // A codec lib/raw-video.ts cannot serve goes to Homey's player as RTSP.
        const codec = rawCodec((await describeSdp(url)) ?? '');
        const served = await this.rtspRelay.serve(url).then((relayed) => (codec ? this.rawVideo.serve(relayed, codec).then((raw) => this.playUrl(raw)) : relayed)).catch((err: unknown) => {
          this.error('could not start the RTSP relay; serving the station directly', err);
          return url;
        });
        this.log(`live: ${redactUrl(served)}`);
        return { url: served };
      };
      video.registerVideoUrlListener(listener);
      await this.registerVideo(video);

      this.video = video;
      this.publication = publication;
      this.videoPath = 'rtsp';
      this.demuxer = demuxer;
      this.urlListener = listener;
      this.log("live video registered over eufy's own RTSP; the camera is contacted when a viewer opens it");
      return true;
    } catch (err) {
      if (this.noteVideoUnsupported(err)) return false;
      this.error('could not register RTSP video; this camera has no live video', err);
      return false;
    }
  }

  /**
   * Record a refusal that belongs to the HOST, and say so once.
   *
   * Returns whether the error was that refusal, so the caller can stop rather than report a
   * camera-shaped failure for something no camera can do anything about.
   */
  private noteVideoUnsupported(err: unknown): boolean {
    if (!isVideoUnsupported(err)) return false;
    if (!EufyCameraDevice.videoUnsupported) {
      EufyCameraDevice.videoUnsupported = true;
      // Names the host, because the answer to "why has my camera no live stream" is usually the host
      // and not the camera. Homey's video API is documented for Homey Pro (2023-2026), Homey Pro mini
      // and Homey Cloud from firmware 12.7.0 — so a Homey Pro from 2019 runs a firmware new enough to
      // install this app and still has no video, and this refusal is the only place that shows.
      this.log(
        `this Homey refuses to register video (${this.hostDescription()}); no camera gets a live stream on it —` +
          " Homey's video API needs a Homey Pro 2023 or newer, a Homey Pro mini, or Homey Cloud",
      );
    }
    return true;
  }

  /**
   * The URL to hand a viewer for video this app serves over HTTP.
   *
   * Where Homey's proxy fails a viewer, for H.264 as well as H.265, their app opens the URL itself — so it
   * names this Homey's LAN address, asked for per view because DHCP can move it. Loopback where that is not
   * known, or does not reach this app: the proxy has to be able to open it too.
   */
  private async playUrl(url: string): Promise<string> {
    const base = await localBaseUrl(this.homey as unknown as LegacyHost);
    if (!base || !URL.canParse(base)) {
      this.log("[live] this Homey's LAN address is not known; handing out the loopback URL");
      return url;
    }
    const lan = new URL(url);
    lan.hostname = new URL(base).hostname;
    const probe = connect(Number(lan.port), lan.hostname);
    try {
      await once(probe, 'connect', { signal: AbortSignal.timeout(LAN_PROBE_MS) });
      return lan.href;
    } catch {
      this.log("[live] this Homey's LAN address does not reach this app; handing out the loopback URL");
      return url;
    } finally {
      probe.destroy();
    }
  }

  /**
   * Re-register live video when the camera's stream carries a codec other than the demuxer it was
   * registered with, and remember the codec for the next registration.
   *
   * The viewer that revealed the mismatch keeps the registration it opened, which cannot decode what it
   * is sent; the next one opens the new registration on the same URL. A codec with no raw demuxer
   * (`av1`) changes nothing.
   */
  private async matchDemuxer(codec: string): Promise<void> {
    const demuxer = demuxerFor(codec);
    if (!demuxer || demuxer === this.demuxer || !this.videoPath) return;
    const videos = (this.homey as unknown as { videos?: ManagerVideos }).videos;
    const listener = this.urlListener;
    if (!videos?.createVideoOther || !listener) return;
    const was = this.demuxer;
    this.demuxer = demuxer;
    try {
      await this.setStoreValue(LIVE_CODEC, codec);
      const previous = this.video;
      const video = await videos.createVideoOther({ demuxer });
      video.registerVideoUrlListener(listener);
      await this.registerVideo(video);
      this.video = video;
      if (previous && videos.unregisterVideo) {
        await videos.unregisterVideo(previous).catch((err: unknown) => this.error('could not free the previous video handle', err));
      }
      this.log(`[live] this camera sends ${codec}, not ${was}; live video re-registered — reopen the camera to start it`);
    } catch (err) {
      this.error(`[live] could not re-register live video for ${codec}`, err);
    }
  }

  /**
   * Move this camera from RTSP to the local egress, after RTSP proved dead at play time.
   *
   * A HomeBase 3 on older firmware refuses TCP 554, and there is no way to know that at registration: the camera
   * reports the publish switch like any other, so `setupRtspVideo` registers, and only the first
   * viewer discovers that nothing is listening. Choosing the path up front would mean publishing
   * every camera on connect to probe it — waking four cameras to answer a question nobody asked.
   *
   * So the discovery happens once, here, and sticks for the session: the RTSP handle is dropped, the
   * publication withdrawn, and `createVideoOther` registered in its place. THIS viewer still gets an
   * error — the URL it is waiting on does not exist — and the next one opens the local stream.
   *
   * Once per device. A camera that has no local path either (no live source, no egress) keeps the
   * RTSP registration it had, so a station that starts answering later is not locked out.
   */
  private async switchToLocalVideo(): Promise<boolean> {
    this.switching ??= (async (): Promise<boolean> => {
      const videos = (this.homey as unknown as { videos?: ManagerVideos }).videos;
      if (!videos) return false;
      this.log('RTSP registered but does not answer; trying a local URL instead');
      if (this.publication?.isForeign) {
        // The one case the app cannot clear itself: a switch it did not set is not its to unset (a NAS
        // recording is not this app's to end), and a station serves ONE camera at a time — so this
        // publication holds the slot the local pull is about to ask for.
        this.log(
          "this camera's RTSP publication was already on when the app attached, so the app will not " +
            'turn it off; if the local stream is refused with "already serving", that publication is why',
        );
      }
      const previous = this.video;
      this.videoPath = undefined;
      if (!(await this.setupLocalVideo(videos))) {
        this.videoPath = 'rtsp';
        this.log('no local URL either; this camera keeps its RTSP registration');
        return false;
      }
      await this.closeStream();
      const publication = this.publication;
      this.publication = undefined;
      this.reclaimed = publication ?? this.reclaimed;
      await publication?.release();
      // Best-effort, and after the replacement is in: a handle this app can no longer reach is a leak,
      // but failing to free it must not undo a switch that already succeeded.
      if (previous && videos.unregisterVideo) {
        await videos.unregisterVideo(previous).catch((err: unknown) => this.error('could not free the RTSP video handle', err));
      }
      this.log('live video switched to a local URL; reopen the camera to start it');
      return true;
    })();
    return this.switching;
  }

  /**
   * Turn off a publish switch this app left on before it restarted.
   *
   * The switch is a persistent device setting and the app is killed routinely — by a crash, an update,
   * or the memory watchdog. Whatever this app turned on just before that stays on, and on the next run
   * the device REPORTS itself published, so the app reads its own leftover publication as a NAS's and
   * refuses to touch it. That is how a camera ends up publishing for good, and on a battery model it
   * is the drain that ends the day.
   *
   * The store is the only thing that survives to say whose it was. The publication's own ownership
   * callback keeps it: cleared once the withdraw is confirmed, kept while it is not — so a withdraw
   * sent before the station's session is up is retried, and sent again on the next restart.
   *
   * The reclaiming publication is the one live video then adopts ({@link reclaimed}), so a viewer who
   * arrives while the withdraw is unconfirmed finds the switch owned by this app rather than reading
   * the camera's report of it as somebody else's publication.
   */
  private async reclaimPublication(): Promise<void> {
    if (this.reclaimAttempted) return;
    this.reclaimAttempted = true;
    if (this.getStoreValue(RTSP_OWNED) !== true) return;
    const rtsp = this.rtsp();
    if (!rtsp) {
      await this.setStoreValue(RTSP_OWNED, false).catch(() => undefined);
      return;
    }
    try {
      this.reclaimed ??= await this.publicationFor(rtsp);
      await this.reclaimed.reclaim();
    } catch (err) {
      this.error('could not withdraw the publication left on by a restart', err);
    }
  }

  /** One publication per device, built the same way whether it is being proved or used. */
  private async publicationFor(rtsp: RtspCapability): Promise<RtspPublication> {
    return new RtspPublication({
      // Looked up per command: the publication outlives a sign-in, which replaces the SDK's device.
      rtsp: {
        publish: () => (this.rtsp() ?? rtsp).publish(),
        withdraw: () => (this.rtsp() ?? rtsp).withdraw(),
      },
      // The device's OWN reported URL — host, path, and the credentials it currently enforces — read
      // from its cloud record. The app READS this rather than imposing a pair, so a camera an NVR or
      // the vendor app already publishes keeps its credentials untouched. `rtsp-video.ts` re-verifies
      // it with a DESCRIBE before serving, since the embedded pair regenerates on every publish toggle.
      reportedUrl: () => this.eufyApp.reportedRtspUrlFor(this.sn),
      describeDevice: () => {
        const own = ownsItsSession(this.eufyApp.client, this.sn);
        const where = own === undefined ? 'station unknown' : own ? 'standalone' : 'behind a HomeBase';
        return `${this.dev?.model ?? 'unknown model'}, ${where}`;
      },
      // A viewer connected to the relay is a viewer watching: Homey asks for the URL once per view,
      // so without this a playing stream is withdrawn a minute in.
      isWatched: () => this.watched,
      isReachable: () => this.getAvailable(),
      // The same question the URL listener asks, asked again where the publish write actually happens.
      // The listener is what produces the right MESSAGE for a viewer; this is what makes "an off camera
      // is never published" true of the object rather than of one call site.
      isPowered: () => (this.hasCapability('onoff') ? !this.switchedOff() : undefined),
      // Device truth for the publish switch (param 1145, reported back as `rtspStream`): a publication
      // the vendor app or a NAS setup already turned on keeps its switch — not re-written, not
      // withdrawn, and its credentials are read, never replaced. Only a camera that was OFF is enabled
      // here, and only that one withdrawn.
      //
      // `getProperties()` answers a CACHE. It refreshes from the cloud record at connect and from P2P
      // notifications after that, and this app sets no freshness policy, so with realtime down the
      // reading can be arbitrarily old. An old reading is `undefined` — "nothing to go on" — never a
      // claim about the device, because reading a stale `true` as somebody else's publication is what
      // leaves a switch on forever.
      isPublished: () => {
        const reading = this.dev?.getProperties()['rtspStream'];
        if (!reading || typeof reading.value !== 'boolean') return undefined;
        return Date.now() - reading.ts > PUBLISH_READING_STALE_MS ? undefined : reading.value;
      },
      // WHEN that reading was taken, which is what tells a publication that did not go off from one
      // that has simply not been re-reported. On a HomeBase the switch is announced when the station
      // STARTS the stream and then nothing moves it, so the reading on hand a minute later — when the
      // tile has closed and the publication is being withdrawn — is the stream's own birth
      // announcement. Dated, it is the stale evidence it is; undated, it read as a switch that
      // refused to go off, every single time. See `stillPublishing` in lib/rtsp-video.ts.
      publishedReadingAt: () => {
        const reading = this.dev?.getProperties()['rtspStream'];
        return typeof reading?.ts === 'number' ? reading.ts : undefined;
      },
      // Ownership has to outlive this process: the app is restarted routinely, and a switch turned on
      // just before that would otherwise be read as foreign next time and never withdrawn.
      onOwnership: (owned) => {
        void this.setStoreValue(RTSP_OWNED, owned).catch((err: unknown) =>
          this.error('could not record who owns the RTSP publication', err),
        );
      },
      onNotServed: () => {
        // A camera that has served before is having a bad moment, not one that cannot.
        if (this.videoPath !== 'rtsp' || this.publishedRtspUrl()) return;
        void this.setStoreValue(RTSP_NOT_SERVED, this.homey.manifest.version)
          .then(() => this.switchToLocalVideo())
          .catch((err: unknown) => this.error('could not move this camera off RTSP', err));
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

  /**
   * Take the still off RTSP, when this camera has a stream that is already serving.
   *
   * A P2P capture opens a live pull, and a live pull is the single most expensive thing this app does
   * to its own memory. A camera whose station is already publishing needs none of it: `ffmpeg` connects
   * to the LAN address, takes a frame, and hands back a JPEG, with nothing crossing this process.
   *
   * **A stored address is not proof it serves.** It is written when one was served, but a publication
   * is withdrawn on idle and its embedded credentials regenerate on every publish toggle — so what was
   * true an hour ago says nothing about now. A `DESCRIBE` answers for the present, and answers fast:
   * a station serving this stream replies in milliseconds, and one that is not refuses the connection
   * just as quickly. Anything else — a silent drop, a 401 from rotated credentials — falls through to
   * P2P rather than being waited on.
   *
   * Publishes nothing itself — this is the "already serving" case, which costs the camera nothing at
   * all. A camera that is NOT serving is published by {@link capturePublishing}, the step after this
   * one; keeping the two apart is what lets this one stay a single LAN round-trip and answer for the
   * cameras that have no publication of this app's to ask (live video off, or a stream a NAS turned
   * on), where asking would be wrong or impossible.
   */
  private async captureOverRtsp(): Promise<Buffer | undefined> {
    const url = this.publishedRtspUrl();
    if (!url) return undefined;
    const binary = await resolveFfmpeg((message) => this.log(message));
    if (!binary) return undefined;
    try {
      const parsed = new URL(url);
      const credentials =
        parsed.username && parsed.password
          ? { username: decodeURIComponent(parsed.username), password: decodeURIComponent(parsed.password) }
          : undefined;
      const status = await describeStatus(parsed.hostname, `${parsed.pathname}${parsed.search}`, {
        port: parsed.port ? Number(parsed.port) : undefined,
        timeoutMs: RTSP_PROBE_MS,
        credentials,
      });
      if (status !== 200) {
        this.log(`[snapshot] the published RTSP stream is not answering right now (${status ?? 'silent'}); using P2P`);
        return undefined;
      }
      const still = await grabStill(binary, url, MAX_DIMENSION, (message) => this.log(message));
      if (!still) {
        this.log('[snapshot] RTSP answered but produced no picture; using P2P');
        return undefined;
      }
      this.log(`[snapshot] taken over RTSP: ${still.width}×${still.height}, no stream opened here`);
      return still.jpeg;
    } catch (err) {
      this.error('[snapshot] could not take the still over RTSP; using P2P', err);
      return undefined;
    }
  }

  /**
   * Publish this camera on demand, take the still off its own stream, and let the idle window close it.
   *
   * The same publication a VIEWER gets: `RtspPublication.url()` is the call a tile opening makes, so a
   * snapshot asks for exactly what live video asks for, and the withdraw that follows is the ordinary
   * idle one — the camera cycles off about a minute later with nothing extra to remember, and two
   * snapshots inside that minute share one publication rather than toggling the switch twice. A Flow
   * taking a still every thirty seconds therefore holds the camera published, the same way a viewer
   * watching it does; that is the trade, and it is the same trade the tile makes.
   *
   * Why this beats the P2P pull below, which is what it comes ahead of: the frames go station →
   * `ffmpeg` child and never enter this process, where a live pull is the single most expensive thing
   * this app does to its own memory. Both wake the camera. Only one of them is charged to the app.
   *
   * Only for a camera this app already publishes for — `publication` exists when RTSP registered as
   * the live path. With live video OFF there is nothing here to ask, and that is the setting's own
   * promise kept ("the camera is never published or woken for it"): those cameras fall through to
   * P2P, as they did before. The refusals `url()` already owns are its own — a camera switched off,
   * one whose station reports no address, one inside its back-off — and each of them lands here as
   * `undefined`, which is the P2P route, not an error.
   */
  private async capturePublishing(): Promise<Buffer | undefined> {
    const publication = this.publication;
    if (!publication || this.rtspNotServed()) return undefined;
    const binary = await resolveFfmpeg((message) => this.log(message));
    if (!binary) return undefined;
    try {
      // The attempt goes on without the snapshot, so a camera that is only late serves the next one.
      const url = await withTimeout(
        publication.url(),
        SNAPSHOT_RTSP_MS,
        () => new Error(`no RTSP stream within ${SNAPSHOT_RTSP_MS} ms`),
        this.homey as unknown as TimeoutClock,
      );
      if (!url) {
        this.log('[snapshot] this camera could not be published for a still; using P2P');
        return undefined;
      }
      // The credentials regenerate on every publish toggle, so the address this just served is the one
      // worth showing on the settings page — the same write the live path makes for the same reason.
      void this.publishRtspUrl(url);
      const still = await grabStill(binary, url, MAX_DIMENSION, (message) => this.log(message));
      if (!still) {
        this.log('[snapshot] the published stream produced no picture; using P2P');
        return undefined;
      }
      this.log(`[snapshot] published for a still: ${still.width}×${still.height}, no stream opened here`);
      return still.jpeg;
    } catch (err) {
      this.error('[snapshot] could not publish this camera for a still; using P2P', err);
      return undefined;
    }
  }

  /**
   * Show the address this camera actually published on, on its own settings page.
   *
   * Written when one is SERVED rather than looked up on demand: reading it means publishing the
   * camera and asking the station over P2P, and a settings screen must not wake a camera to fill a
   * field in. So it is empty until live video has been opened once, and then holds the real thing.
   *
   * Credentials included, deliberately — pasting it into a NAS or VLC is the whole point of showing
   * it, and the device enforces its own pair. The hint says so.
   *
   * A SETTING rather than a capability, and the one control here that could not move: `WITHHELD` in
   * lib/capability-map.ts states that this value must never become a visible capability, because a
   * tile sensor would put a credential on screen and a permanent time-series of it into Insights. A
   * settings label is the deliberate exception. The consequence is that the catch-all driver does not
   * carry it — its settings are only what every eufy device has — so a camera paired there skips this
   * rather than failing on a row its driver never declared.
   */
  /**
   * The address this camera was last seen serving on, or `undefined`.
   *
   * Guarded on the row EXISTING, not just on its value: the catch-all driver does not declare it — its
   * settings are only what every eufy device has — so a camera paired there has no such setting and
   * reading one Homey never stored would be asking a question about a field that is not there. Empty
   * is how Homey stores "unset", and is the same answer as absent.
   */
  private publishedRtspUrl(): string | undefined {
    if (!(RTSP_URL in (this.getSettings() as Record<string, unknown>))) return undefined;
    const raw = this.getSetting(RTSP_URL) as unknown;
    const value = typeof raw === 'string' ? raw.trim() : '';
    return value === '' ? undefined : value;
  }

  /** Whether this app version found that the camera's RTSP does not serve. See {@link RTSP_NOT_SERVED}. */
  private rtspNotServed(): boolean {
    return this.getStoreValue(RTSP_NOT_SERVED) === this.homey.manifest?.version && !this.publishedRtspUrl();
  }

  private async publishRtspUrl(url: string): Promise<void> {
    if (!(RTSP_URL in (this.getSettings() as Record<string, unknown>))) return;
    if (this.getSetting(RTSP_URL) === url) return;
    await this.setSettings({ [RTSP_URL]: url }).catch((err: unknown) =>
      this.error('could not record the RTSP address in this device\'s settings', err),
    );
  }

  /**
   * `dev.rtsp()`, present only on a camera that reports the publish switch (param 1145).
   *
   * Carries `publish()` and `withdraw()` — the app turns the switch on for a camera that was off, and
   * off again on idle. It never writes credentials: the URL (with its pair) is read from the device's
   * record, never imposed. Fetched fresh each call.
   *
   * A camera the SDK installs no publish switch on — one behind a HomeBase S1 Pro, whose control
   * channel cannot carry it — has no RTSP here at all, so live video takes the relay instead.
   */
  private rtsp(): RtspCapability | undefined {
    const rtsp = (this.dev as (EufyDevice & { rtsp?: () => Partial<RtspCapability> | undefined }) | undefined)?.rtsp?.();
    if (typeof rtsp?.publish !== 'function' || typeof rtsp.withdraw !== 'function') return undefined;
    return rtsp as RtspCapability;
  }

  /**
   * Whether this camera reports RTSP but its station cannot switch it on — a camera behind a HomeBase
   * S1 Pro, where the SDK installs no publish switch.
   *
   * "RTSP only" then names a path that cannot exist, so the relay stands in for it rather than the
   * camera having no live video at all. A camera that never reported RTSP is not this case: it keeps
   * the relay opt-in, because the relay is the one path that costs this app memory.
   */
  private rtspUnswitchable(): boolean {
    const rtsp = (this.dev as (EufyDevice & { rtsp?: () => Partial<RtspCapability> | undefined }) | undefined)?.rtsp?.();
    return rtsp !== undefined && this.rtsp() === undefined;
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

  /** Take this camera's feed out of the app's egress, which otherwise keeps it — and this device — for good. */
  private unpublishLocal(): void {
    if (!this.localUrl) return;
    this.liveHost()?.unpublish(this.localUrl);
    this.localUrl = undefined;
  }

  /** The app's egress, which serves this camera's local URL. */
  private liveHost(): LiveEgress | undefined {
    return (this.homey.app as unknown as { liveEgress?: LiveEgress }).liveEgress;
  }

  /**
   * Stop publishing when this device goes away — nothing else will.
   *
   * The feed, the video and the images are app-wide registrations that hold this device and its last
   * pictures, so they are handed back too.
   */
  override async onDeleted(): Promise<void> {
    await this.closeStream();
    await this.publication?.release();
    this.unpublishLocal();
    const videos = (this.homey as unknown as { videos?: ManagerVideos }).videos;
    if (this.video && videos?.unregisterVideo) {
      await videos.unregisterVideo(this.video).catch((err: unknown) => this.error('could not free the video handle', err));
    }
    for (const image of [this.eventImage, this.snapshotImage]) {
      if (image) await this.homey.images.unregisterImage(image as never).catch((err: unknown) => this.error('could not free an image', err));
    }
    await super.onDeleted();
  }

  override async onUninit(): Promise<void> {
    await this.closeStream();
    await this.publication?.release();
    await super.onUninit();
  }

}

export default EufyCameraDevice;
