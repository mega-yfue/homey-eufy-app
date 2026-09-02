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
 * Live video prefers **eufy's own RTSP server** and falls back to this app's HLS one. RTSP is by far
 * the shorter path — Homey's player pulls straight from the station, so no video enters this process
 * — but it only exists on a camera that reports the publish switch, and only where there is a LAN to
 * reach the station on. See {@link EufyCameraDevice.setupRtspVideo} and lib/rtsp-video.ts.
 *
 * A snapshot takes whichever route is cheapest for how this camera is already streaming:
 *
 *   1. **`ffmpeg` off the RTSP stream** — the camera is already publishing for the live tile, so this
 *      is one connection and no P2P session, and ffmpeg reads every profile.
 *   2. **The in-process Broadway decoder** — needs nothing installed and works on Homey Cloud, but
 *      handles only H.264 Baseline, and refuses by name rather than producing a wrong picture.
 *   3. **The SDK's `snapshotLive()`** — handles anything, needs an `ffmpeg` binary.
 */

import type { Device as EufyDevice } from '@mega-yfue/eufy-sdk';
import { EufyDeviceBase } from './device-base.js';
import { openLiveMux } from './live-mux.js';
import { answerOffer, extractSdp, type WebrtcSession } from './webrtc-video.js';
import type { CameraSource } from './media-server.js';
import { isCloud } from './platform.js';
import { generateCredentials, grabStill, redactUrl, type RtspCredentials } from './rtsp.js';
import { RtspPublication, type RtspCapability } from './rtsp-video.js';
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
  createVideoRTSP?(): Promise<VideoHandle>;
  createVideoWebRTC?(): Promise<WebrtcVideoHandle>;
}

/** `createVideoWebRTC`'s handle: the offer comes FROM the phone, this app answers and streams. */
interface WebrtcVideoHandle {
  registerOfferListener(listener: (data: unknown) => Promise<{ answerSdp: string; streamId?: string }>): void;
  registerKeepAliveListener?(listener: (data: unknown) => Promise<void> | void): void;
}


/** Where this camera's live video comes from, once one has been registered. */
type VideoPath = 'webrtc' | 'rtsp' | 'hls';

/** The store key holding this camera's RTSP credentials. Per device, minted once, never logged. */
const RTSP_STORE_KEY = 'rtspCredentials';

/**
 * The store key remembering that RTSP was PROVED to work on this camera.
 *
 * Presence is the whole signal — the path itself is re-probed at play time, since an address can
 * move. Absent means "not proved (yet)", and the camera gets HLS.
 */
const RTSP_PROVED_KEY = 'rtspProved';

/**
 * Publish-probes run one at a time, app-wide. Whether a station can serve several cameras at once
 * is exactly what is in dispute (the SDK doc says one, a field report says five) — and if it really
 * is one, eight cameras probing in parallel at connect would withdraw each other and every one of
 * them would remember a false "no".
 */
let rtspProbeQueue: Promise<unknown> = Promise.resolve();
function enqueueRtspProbe<T>(probe: () => Promise<T>): Promise<T> {
  const turn = rtspProbeQueue.then(probe, probe);
  rtspProbeQueue = turn.catch(() => undefined);
  return turn;
}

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
    if (this.publication && this.eufyApp.ffmpegPath) return true;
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
    // The camera is already publishing for the live tile on this path, so a still costs one ffmpeg
    // connection and no P2P session at all — and ffmpeg reads every profile, which the in-process
    // decoder does not.
    const fromRtsp = await this.rtspStill();
    if (fromRtsp) return fromRtsp;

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
        // A property of the stream, not of the moment — every keyframe after this one says the same.
        // Nothing is fetched: no Homey can exec a binary, and a self-hosted owner installs one.
        this.log(`in-process decoding is not possible for this camera: ${err.message}`);
        this.decoder = 'ffmpeg';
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

  /** Which path the registered live video uses, or `undefined` before one is registered. */
  private videoPath?: VideoPath;

  /** This camera's RTSP publication, while one is registered. See lib/rtsp-video.ts. */
  private publication?: RtspPublication;

  /**
   * Register live video, preferring eufy's own RTSP server.
   *
   * RTSP first because it is the shorter path by a long way: Homey's player pulls straight from the
   * station, so the video never enters this process — no P2P session here, no muxer, no rolling
   * window of 1080p fragments on a memory-constrained Homey. The HLS path is what covers everything
   * RTSP cannot: a camera that does not report the publish switch, Homey Cloud (no LAN to reach a
   * station on), and any camera whose address or path this app cannot confirm.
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

    // RTSP-only means exactly that: the station serves the video and this app stays out of the
    // media path entirely — no P2P pull, no werift peer, no per-viewer DTLS. On a platform that
    // kills this app over invisible RSS, that offload is the whole point of the setting, so WebRTC
    // must not win the registration first.
    if (!this.eufyApp.rtspOnly && (await this.setupWebrtcVideo(videos))) return;
    if (await this.setupRtspVideo(videos)) return;

    if (this.eufyApp.rtspOnly) {
      // The user has asked for RTSP and nothing else — which makes the setting itself the probe
      // trigger: without proof RTSP never registers, and this branch used to end without ever
      // probing, a dead end no restart could escape. Probing in the background (it publishes and
      // waits for the station's server, seconds per camera) keeps connect() moving; a stored "no"
      // is re-tested here because the user is explicitly asking again.
      this.log('live video is set to RTSP only; proving the station serves it');
      void (async () => {
        await this.proveRtsp(true);
        if (this.videoPath) return;
        if (await this.setupRtspVideo(videos)) return;
        this.log('RTSP did not prove on this camera; no live video while RTSP-only is set');
      })().catch((err) => this.error('could not set up RTSP-only video', err));
      return;
    }
    if (!this.camera()?.live) {
      this.log('this camera offers neither RTSP nor a live feed; no live video');
      return;
    }

    try {
      const video = await videos.createVideoHLS();
      video.registerVideoUrlListener(async () => ({ url: await this.eufyApp.mediaUrlFor(this.sn) }));
      await this.registerVideo(video);
      this.videoPath = 'hls';
      this.log('live video over HLS, served by this app');
    } catch (err) {
      this.error('could not register live video', err);
    }

    // Having registered something that works, find out in the BACKGROUND whether the shorter path
    // would also work — and if it would, use it from the next connect. Never blocks this one: proving
    // it means publishing the camera and waiting for its server to come up, which is seconds per
    // camera, and paying that in `connect()` would hold up every other device behind it.
    void this.proveRtsp();
  }

  /**
   * Publish once, see whether anything serves, withdraw, and remember the answer.
   *
   * Runs at most once per device — the answer is kept in the store, so a restart goes straight to
   * RTSP and a camera that cannot do it is not re-probed at every login.
   */
  private async proveRtsp(retryNo = false): Promise<void> {
    const remembered = this.getStoreValue(RTSP_PROVED_KEY);
    // A remembered yes always stands; a remembered no stands unless the caller is acting on an
    // explicit fresh ask (RTSP-only mode) — a user testing RTSP must not be blocked forever by one
    // failed probe from before their station was reachable.
    if (remembered !== null && remembered !== undefined && !(retryNo && remembered === false)) return;
    const rtsp = this.rtsp();
    if (!rtsp || isCloud(this.homey)) return;

    // NOT on a battery camera unless the user asked for it. The SDK's own guidance: "a published
    // stream encodes continuously… The feature is meant for mains-powered cameras feeding a recorder.
    // Check `dev.has("battery")` before offering it, leave it off by default." Probing publishes, so
    // proving RTSP on a battery camera costs battery for a feature it should not be offered anyway.
    // Supplying an address or a path — or switching the app to RTSP-only — is the explicit ask that
    // overrides this.
    const asked = this.eufyApp.rtspOnly || Boolean(this.textSetting('rtspHost') ?? this.textSetting('rtspPath'));
    if (!asked && this.dev?.has('battery')) {
      this.log('battery camera: not publishing to test RTSP, which would keep it encoding');
      return;
    }

    try {
      const path = await enqueueRtspProbe(async () => (await this.publicationFor(rtsp)).verify());
      await this.setStoreValue(RTSP_PROVED_KEY, Boolean(path));
      this.log(
        path
          ? `eufy's own RTSP server works here; live video will use it`
          : "this camera's RTSP server did not answer",
      );
    } catch (err) {
      // Not remembered as a no: a station that was unreachable this once may answer next time, and a
      // permanent `false` would be a worse mistake than probing again.
      this.log('could not prove RTSP; staying on HLS', err);
    }
  }

  /** WebRTC sessions in flight, by the streamId handed back to Homey. */
  private readonly webrtcSessions = new Map<string, WebrtcSession>();

  /**
   * Register live video over WebRTC — the preferred path wherever Homey offers it.
   *
   * Homey's player sends an SDP OFFER when the user opens the tile; this app answers it with a
   * werift peer and pushes the camera's NALUs as RTP. No muxer, no playlist polling, no fragment
   * window: frames are forwarded as they arrive and retained nowhere, and latency is RTP-across-a-
   * LAN rather than a three-segment live playlist. werift is pure TypeScript, which is what lets a
   * platform that will not exec a binary terminate DTLS-SRTP at all.
   *
   * Returns whether it registered; `false` falls through to RTSP, then HLS.
   */
  private async setupWebrtcVideo(videos: ManagerVideos): Promise<boolean> {
    const camera = this.camera();
    if (!videos.createVideoWebRTC || !camera?.live) return false;

    try {
      const video = await videos.createVideoWebRTC();
      video.registerOfferListener(async (data) => {
        // The payload shape is not documented and the first guess was wrong on hardware: the
        // listener got a payload without `offerSdp` and the failure surfaced two errors deep. So the
        // SDP is EXTRACTED rather than destructured — every plausible key, or the payload itself
        // when it is the string — and a shape with none of them logs its keys, which is the one
        // thing the next log needs to carry to settle the real shape.
        const offerSdp = extractSdp(data);
        if (!offerSdp) {
          const keys = data && typeof data === 'object' ? Object.keys(data).join(', ') : typeof data;
          this.error(`[webrtc] offer payload carried no SDP (keys: ${keys})`);
          throw new Error(this.homey.__('error.action_unavailable'));
        }
        // Failures are logged HERE as well as thrown: Homey renders a rejected offer as a bare
        // "stream unavailable", and without this line the log showed nothing at all.
        const session = await answerOffer(offerSdp, {
          open: () => camera.live!(),
          log: (...args) => this.log(...args),
          error: (...args) => this.error(...args),
        }).catch((err: unknown) => {
          this.error('[webrtc] offer failed', err);
          throw err;
        });
        // The session closes ITSELF on peer failure or keep-alive silence; the map must follow, or
        // it grows by one entry per opened tile for the life of the device.
        const originalClose = session.close.bind(session);
        (session as { close: () => Promise<void> }).close = async () => {
          this.webrtcSessions.delete(streamId);
          await originalClose();
        };
        const streamId = `${this.sn}-${Date.now().toString(36)}`;
        this.webrtcSessions.set(streamId, session);
        this.log('[webrtc] answering an offer');
        return { answerSdp: session.answerSdp, streamId };
      });
      // Keep-alives are a BONUS signal, never the lifeline: on hardware none ever arrived, and a
      // session whose idle timer depended on them died at exactly idleMs + one sweep while the
      // user was watching. Liveness comes from the peer connection itself (see webrtc-video.ts);
      // this listener only settles, once, whether the platform sends these events at all.
      let sawKeepAlive = false;
      if (!video.registerKeepAliveListener) {
        this.log('[webrtc] this platform exposes no keep-alive listener; peer state is the liveness signal');
      }
      video.registerKeepAliveListener?.((data) => {
        if (!sawKeepAlive) {
          sawKeepAlive = true;
          const keys = data && typeof data === 'object' ? Object.keys(data).join(', ') : typeof data;
          this.log(`[webrtc] first keep-alive arrived (keys: ${keys})`);
        }
        // Hardware settled the shape: the payload IS the streamId, as a bare string.
        const streamId =
          typeof data === 'string' ? data : (data as { streamId?: unknown } | undefined)?.streamId;
        const session = typeof streamId === 'string' ? this.webrtcSessions.get(streamId) : undefined;
        if (session) session.keepAlive();
        // Unrecognised shape or id? Keep every session for this camera alive rather than letting
        // the right one idle out over a payload difference.
        else for (const s of this.webrtcSessions.values()) s.keepAlive();
      });
      await this.registerVideo(video);
      this.videoPath = 'webrtc';
      this.log('live video over WebRTC, streamed by this app');
      return true;
    } catch (err) {
      this.error('could not register WebRTC video; trying the next path', err);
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
   * Returns whether it registered. `false` means the caller should fall back to HLS.
   */
  private async setupRtspVideo(videos: ManagerVideos): Promise<boolean> {
    const rtsp = this.rtsp();
    if (!rtsp) return false;
    if (!videos.createVideoRTSP) {
      if (this.eufyApp.rtspOnly) this.log('this Homey offers no RTSP video registration; RTSP-only cannot work here');
      return false;
    }
    if (isCloud(this.homey)) {
      // The app runs in Athom's datacenter with no route to the customer's LAN, so a station address
      // is unreachable by construction. HLS is served from inside the same sandbox and does work.
      this.log('Homey Cloud has no LAN route to the station; using HLS');
      return false;
    }
    // PROOF, not the presence of the accessor. `dev.rtsp()` only means the camera reports the publish
    // switch — it says nothing about whether a station can be reached at an address this app can
    // work out, or whether it serves a path this app knows. Registering on the accessor alone gave
    // cameras a handle that threw at every play, with the HLS path that would have worked never
    // registered at all. So RTSP is used only once it has actually served; see `proveRtsp`.
    if (!this.getStoreValue(RTSP_PROVED_KEY)) return false;

    try {
      const publication = await this.publicationFor(rtsp);
      const video = await videos.createVideoRTSP();
      video.registerVideoUrlListener(async () => {
        const url = await publication.url();
        if (!url) {
          // It worked once and does not now — a station that moved, or a camera that stopped serving.
          // Forgetting the proof puts this device back on HLS at the next connect rather than leaving
          // it with a handle that cannot answer.
          await this.setStoreValue(RTSP_PROVED_KEY, false).catch(() => {});
          this.error('RTSP stopped answering; falling back to HLS on the next restart');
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
      this.error('could not register RTSP video; falling back to HLS', err);
      return false;
    }
  }

  /**
   * A still off the RTSP stream, or `undefined` when this camera has no publication or this Homey has
   * no `ffmpeg`.
   *
   * Never throws: every failure here has a fallback behind it, and a snapshot that took the long way
   * round is better than one that did not happen.
   */
  private async rtspStill(): Promise<Buffer | undefined> {
    const ffmpeg = this.eufyApp.ffmpegPath;
    if (!this.publication || !ffmpeg) return undefined;
    try {
      const url = await this.publication.url();
      if (!url) return undefined;
      return await grabStill(ffmpeg, url);
    } catch (err) {
      this.log('snapshot over RTSP failed; trying the other decoders', err);
      return undefined;
    }
  }

  /** One publication per device, built the same way whether it is being proved or used. */
  private async publicationFor(rtsp: RtspCapability): Promise<RtspPublication> {
    return new RtspPublication({
      rtsp,
      credentials: await this.rtspCredentials(),
      // A user-supplied address wins: this app derives one from the station's cloud record, and that
      // record can carry no private IP at all — which is what "no LAN address" in the log means.
      lanIp: async () => this.textSetting('rtspHost') ?? (await this.eufyApp.lanIpFor(this.sn)),
      path: () => this.textSetting('rtspPath'),
      log: (...args) => this.log(...args),
    });
  }

  /** A text device setting, or `undefined` when it is empty — which is how Homey stores "unset". */
  private textSetting(key: string): string | undefined {
    const raw = this.getSetting(key) as unknown;
    const value = typeof raw === 'string' ? raw.trim() : '';
    return value === '' ? undefined : value;
  }

  /** `dev.rtsp()`, present only on a camera that reports the publish switch (param 1145). */
  private rtsp(): RtspCapability | undefined {
    return (this.dev as (EufyDevice & { rtsp?: () => RtspCapability | undefined }) | undefined)?.rtsp?.();
  }

  /**
   * This camera's RTSP credentials, minted once and kept in the device store.
   *
   * Per device rather than per app: they are written to the camera itself, and a shared secret would
   * mean one camera's stolen URL opened every other. Kept in the store so a restart does not have to
   * re-write them, and so the URL Homey plays stays the same across one.
   */
  private async rtspCredentials(): Promise<RtspCredentials> {
    const stored = this.getStoreValue(RTSP_STORE_KEY) as RtspCredentials | undefined;
    if (stored?.username && stored.password) return stored;
    const fresh = generateCredentials();
    await this.setStoreValue(RTSP_STORE_KEY, fresh);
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

  /** Stop publishing and streaming when this device goes away — nothing else will. */
  override async onDeleted(): Promise<void> {
    await this.closeVideoSessions();
    await this.publication?.release();
    await super.onDeleted();
  }

  override async onUninit(): Promise<void> {
    await this.closeVideoSessions();
    await this.publication?.release();
    await super.onUninit();
  }

  private async closeVideoSessions(): Promise<void> {
    const open = [...this.webrtcSessions.values()];
    this.webrtcSessions.clear();
    await Promise.all(open.map((s) => s.close().catch(() => {})));
  }

  /** What the media server needs to serve this camera. */
  cameraSource(): CameraSource | undefined {
    const camera = this.camera();
    if (!camera?.live) return undefined;

    return {
      // The raw live feed, muxed in-app with jmuxer — see lib/live-mux.ts. The SDK's own
      // `recordFragments()` used to be an alternative here and is deliberately NOT one any more:
      // Homey fetched its fragments and decoded nothing, every time, so a "fallback" to it was a
      // fallback to a black tile. A camera with no raw feed has no live video, which at least says
      // so instead of pretending.
      open: async (handlers) => openLiveMux(() => camera.live!(), handlers),
      snapshotStored: camera.snapshotStored ? async () => camera.snapshotStored!() : undefined,
      // `?fresh=1` is someone deliberately asking for a new one, so it still captures — unlike the
      // image producer, which Homey calls whenever it feels like drawing the tile.
      snapshotLive: this.canSnapshot(camera) ? () => this.takeSnapshot() : undefined,
    };
  }

}

export default EufyCameraDevice;
