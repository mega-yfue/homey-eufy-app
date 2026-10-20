/**
 * Live video over WebRTC — the camera's NALUs pushed straight to the viewer's player.
 *
 * Homey's `createVideoWebRTC` inverts the usual arrangement: the MOBILE APP generates an SDP offer
 * when the user opens the tile, and this app must answer it and then send media. werift terminates
 * the peer — ICE, DTLS-SRTP — in pure TypeScript, which matters on a platform that spawns no binary.
 *
 * It is the one live path that needs neither a LAN route from the viewer nor a URL: the app is the
 * media endpoint itself. No muxer (H.264 rides RTP natively), no playlist, no fragment window in
 * memory; frames are forwarded as they arrive and retained nowhere.
 *
 * What it costs: DTLS-SRTP encrypts every packet in JS, so CPU per viewer is real, and each viewer
 * is a full peer. The camera pull is shared — the SDK's live() is a SHARED consumer — so N viewers
 * cost N encryptions of the same frames, not N camera sessions.
 */

import { memorySuffix } from './memory.js';
import type { LiveFrame, LiveSource } from './snapshot.js';

/** Pull the SDP out of whatever shape the platform hands the listener. `v=0` opens every SDP. */
export function extractSdp(data: unknown): string | undefined {
  if (typeof data === 'string') return data.startsWith('v=0') ? data : undefined;
  if (!data || typeof data !== 'object') return undefined;
  const record = data as Record<string, unknown>;
  for (const key of ['offerSdp', 'offer', 'sdp']) {
    const value = record[key];
    if (typeof value === 'string' && value.startsWith('v=0')) return value;
    // One level of nesting covers `{ offer: { sdp } }`, the other common shape.
    if (value && typeof value === 'object') {
      const inner = (value as Record<string, unknown>).sdp;
      if (typeof inner === 'string' && inner.startsWith('v=0')) return inner;
    }
  }
  return undefined;
}

/** The offer Homey hands over and the answer it wants back — `registerOfferListener`'s shape. */
export interface OfferExchange {
  offerSdp: string;
  answerSdp: string;
}

export interface WebrtcSessionOptions {
  /**
   * Open the camera's live feed. Called once per session, AFTER the answer is produced and without
   * holding it up: a P2P connect can take longer than the player waits for its answer. A feed that
   * cannot be opened closes the session.
   */
  open(): Promise<LiveSource>;
  log?(...args: unknown[]): void;
  error?(...args: unknown[]): void;
  /**
   * Tear the session down when nothing has confirmed liveness for this long. A CONNECTED peer
   * confirms itself — DTLS-SRTP only stands while both ends hold it up — so this only reaps
   * sessions that never finished connecting or lost their disconnect event. It must NOT depend on
   * Homey's keep-alive listener: on hardware those events never arrived, and an idle timer fed
   * only by them executed every watched stream at exactly idleMs + one sweep.
   */
  idleMs?: number;
  /**
   * ICE servers for the answering peer. Without one it offers only its host candidates, which reach a
   * viewer on the same network and no other; a host with no LAN in common with its viewers needs at
   * least a STUN server for a server-reflexive candidate.
   */
  iceServers?: { urls: string }[];
  /** Called once when the session closes, whatever closed it. */
  onClose?(): void;
}

const DEFAULT_IDLE_MS = 45_000;

/** 90 kHz is the RTP clock every H.264 profile uses. */
const RTP_CLOCK = 90_000;

/**
 * Synthesises a smooth media clock for frames whose transport carries no timestamp.
 *
 * The camera's P2P delivery is BURSTY — several access units land almost at once, then a gap — and
 * eufy's wire format has no PTS to recover the capture cadence from. Stamping frames with their
 * arrival time therefore passes the transport's jitter straight into the RTP timestamps, and the
 * player renders exactly what the timestamps say: a burst of frames at nearly the same instant,
 * then a freeze. Watched on hardware, that is stutter.
 *
 * So the clock ticks at the stream's own cadence instead, and both halves are shaped by what the
 * hardware actually delivers: RUNS of frames ~40 ms apart separated by stalls of half a second and
 * more, averaging out to the camera's real frame rate.
 *
 * - The cadence estimate is a sliding window over arrivals — total span over frame count — because
 *   it must INCLUDE the stalls: a per-interval average that excludes them measures the intra-run
 *   spacing (~41 ms) instead of the true cadence (~70 ms), ticks the media clock too slowly, and
 *   drifts behind wall clock through every stall. That drift is what froze the stream: each time it
 *   passed a snap threshold the timestamps jumped, and a timestamp discontinuity reads to the
 *   player as a broken stream.
 * - Re-anchoring therefore never snaps inside a live stream: each frame steps the clock toward
 *   wall time, with the step clamped to [½ tick, 2 ticks] — playback never runs slower than half
 *   nor faster than double cadence, jitter is attenuated tenfold, and a stall is caught up over a
 *   few frames instead of discharged as one jump. Only a multi-second gap snaps, because that is a
 *   paused stream restarting, not jitter.
 */
export class CadenceClock {
  private readonly arrivals: number[] = [];
  private readonly nominalMs: number;
  private mediaMs?: number;

  constructor(nominalFps = 15) {
    this.nominalMs = 1000 / nominalFps;
  }

  /** The estimated frame interval, ms. Exposed for the stats line. */
  get intervalMs(): number {
    const a = this.arrivals;
    // Too few frames to span a run-stall cycle; the nominal rate is closer than any early guess.
    if (a.length < 8) return this.nominalMs;
    const span = a[a.length - 1]! - a[0]!;
    return Math.min(200, Math.max(10, span / (a.length - 1)));
  }

  /** Media time in ms for a frame arriving `arrivalMs` after the stream started. */
  at(arrivalMs: number): number {
    this.arrivals.push(arrivalMs);
    if (this.arrivals.length > 90) this.arrivals.shift();
    if (this.mediaMs === undefined || arrivalMs - this.mediaMs > 3000) {
      this.mediaMs = arrivalMs;
      return this.mediaMs;
    }
    const tick = this.intervalMs;
    const correction = 0.1 * (arrivalMs - this.mediaMs - tick);
    const step = Math.min(2 * tick, Math.max(tick / 2, tick + correction));
    this.mediaMs += step;
    return this.mediaMs;
  }
}

/** One live WebRTC session: a peer, a camera pull, and the pump between them. */
export interface WebrtcSession {
  readonly answerSdp: string;
  /** Whether the session has torn itself down (peer failure, idle reap, or an explicit close). */
  readonly closed: boolean;
  /** Homey's keep-alive arrived — the player is still there. */
  keepAlive(): void;
  close(): Promise<void>;
}

/**
 * Answer an offer and start pumping the camera into the peer.
 *
 * Resolves with the answer as soon as ICE gathering is done; the camera feed is opened behind it
 * (see {@link WebrtcSessionOptions.open}), and frames flow once both the feed and the peer are up.
 *
 * The werift import is dynamic and cached: the stack is a few MB of JS that only a camera someone
 * actually watches should pay for.
 */
export async function answerOffer(offerSdp: string, opts: WebrtcSessionOptions): Promise<WebrtcSession> {
  if (typeof offerSdp !== 'string' || !offerSdp.includes('m=')) {
    // Guarded HERE because the caller's shape guess already missed once: Homey handed the listener a
    // payload without the key this code read, `setRemoteDescription` threw on undefined, and the
    // m-lines diagnostic below then crashed on the same undefined — two errors deep before the first
    // honest one.
    throw new Error(`the offer is not an SDP (got ${typeof offerSdp})`);
  }
  const { RTCPeerConnection, MediaStreamTrack, RTCRtpCodecParameters, RtpPacket, RtpHeader } = await import('werift');
  const { packetize } = await import('./rtp-h264.js');

  // Baseline-and-up H.264, packetization-mode 1. `level-asymmetry-allowed` because the camera picks
  // its own level and the player has no say in it.
  const h264 = new RTCRtpCodecParameters({
    mimeType: 'video/H264',
    clockRate: RTP_CLOCK,
    rtcpFeedback: [{ type: 'nack' }, { type: 'nack', parameter: 'pli' }, { type: 'goog-remb' }],
    parameters: 'packetization-mode=1;profile-level-id=42e01f;level-asymmetry-allowed=1',
  });
  // Opus is configured even though nothing is SENT on it. A phone's offer carries an audio m-line
  // (talkback) and a datachannel beside the video, and werift refuses the WHOLE offer if any m-line
  // has no matching codec — "negotiate codecs failed", which the tile renders as "stream
  // unavailable". Reproduced exactly with a phone-shaped offer; audio media can ride it later.
  const opus = new RTCRtpCodecParameters({
    mimeType: 'audio/opus',
    clockRate: 48_000,
    channels: 2,
  });

  const pc = new RTCPeerConnection({
    codecs: { video: [h264], audio: [opus] },
    ...(opts.iceServers ? { iceServers: opts.iceServers } : {}),
  });
  const track = new MediaStreamTrack({ kind: 'video' });
  pc.addTrack(track);
  // An audio track is added — but ONLY when the offer carries an audio m-line — even though no
  // audio RTP is ever written. Without one, werift REJECTS the phone's audio m-line — port 0 —
  // while still listing its mid in `a=group:BUNDLE`, and Chrome refuses the whole answer over
  // exactly that contradiction: "The m= section with mid='1' should be rejected". With the track,
  // the section is answered `sendonly` on a real port and carries silence; camera audio can ride
  // it later. The offer check matters just as much: against an offer with NO audio m-line the
  // track is an orphan whose transport can never connect, and werift then aggregates the whole
  // peer's connectionState to `failed` while video flows regardless — which would make the
  // connected-peer liveness check below read a healthy session as dead.
  if (/^m=audio /m.test(offerSdp)) pc.addTrack(new MediaStreamTrack({ kind: 'audio' }));

  try {
    await pc.setRemoteDescription({ type: 'offer', sdp: offerSdp });
  } catch (err) {
    // The one line that turns "stream unavailable" into a diagnosis: what the offer asked for.
    const mLines = [...offerSdp.matchAll(/^m=(\S+)/gm)].map((m) => m[1]).join(', ');
    opts.error?.(`[webrtc] could not negotiate the offer (m-lines: ${mLines})`, err);
    try {
      await pc.close();
    } catch {
      /* already down */
    }
    throw err;
  }
  await pc.setLocalDescription(await pc.createAnswer());
  // werift resolves setLocalDescription once ICE gathering is done, so the SDP is complete here —
  // no trickle round-trip exists in Homey's exchange, the answer has to carry the candidates.
  const answerSdp = pc.localDescription?.sdp;
  if (!answerSdp) throw new Error('no answer SDP was produced');

  let stream: LiveSource | undefined;

  let seq = Math.floor(Math.random() * 0xffff);
  const ssrc = Math.floor(Math.random() * 0xffffffff) >>> 0;
  const startedAt = Date.now();
  let sawKeyframe = false;
  const clock = new CadenceClock();

  // Packets leave through a paced queue, not in one synchronous blast. A 2K keyframe fragments
  // into 100–200 packets; fired back-to-back they are exactly the burst a phone's WiFi drops, and
  // recovery cannot be counted on — werift's retransmission cache is a hardcoded 128-packet ring,
  // so the front of a large keyframe is already evicted by its own tail when the NACK for it
  // arrives. Sixteen packets (~19 KB) every couple of milliseconds spreads the largest keyframe
  // over ~25 ms, comfortably inside a frame interval.
  const PACE_CHUNK = 16;
  const PACE_GAP_MS = 2;
  /** Past this the link is not draining; frames are dropped whole (below), never mid-frame. */
  const QUEUE_LIMIT = 1024;
  const sendQueue: InstanceType<typeof RtpPacket>[] = [];
  let pumping = false;
  let queuePeak = 0;
  const pump = (): void => {
    if (closed) {
      sendQueue.length = 0;
      pumping = false;
      return;
    }
    for (let i = 0; i < PACE_CHUNK && sendQueue.length > 0; i += 1) {
      try {
        track.writeRtp(sendQueue.shift()!);
      } catch (err) {
        opts.error?.('[webrtc] writeRtp', err);
      }
    }
    if (sendQueue.length > 0) setTimeout(pump, PACE_GAP_MS);
    else pumping = false;
  };

  let framesSent = 0;
  let framesDropped = 0;
  let lastFrameAt: number | undefined;
  let maxGapMs = 0;

  const sendFrame = (frame: LiveFrame): void => {
    const nowMs = Date.now();
    if (lastFrameAt !== undefined) maxGapMs = Math.max(maxGapMs, nowMs - lastFrameAt);
    lastFrameAt = nowMs;
    // Nothing before the first keyframe decodes, and sending it anyway makes some players wait for
    // a picture that cannot come instead of asking (PLI) for one that can.
    if (!sawKeyframe) {
      if (!frame.keyframe) return;
      sawKeyframe = true;
    }
    if (sendQueue.length >= QUEUE_LIMIT) {
      // The link is behind by seconds of video. Sending harder cannot help; drop whole frames and
      // resynchronise at the next keyframe, which is the only frame a decoder can rejoin at.
      sendQueue.length = 0;
      sawKeyframe = false;
      framesDropped += 1;
      return;
    }
    const timestamp = (Math.round(clock.at(nowMs - startedAt) * (RTP_CLOCK / 1000)) >>> 0) % 0x100000000;
    for (const { payload, last } of packetize(frame.data)) {
      const header = new RtpHeader({
        version: 2,
        payloadType: 96, // rewritten by the track to the negotiated PT; werift keys on the track
        marker: last,
        sequenceNumber: seq,
        timestamp,
        ssrc,
      });
      seq = (seq + 1) & 0xffff;
      sendQueue.push(new RtpPacket(header, payload));
    }
    framesSent += 1;
    queuePeak = Math.max(queuePeak, sendQueue.length);
    if (!pumping) {
      pumping = true;
      pump();
    }
  };

  // One line every 30 s while streaming: enough to read cadence and congestion off a device log
  // without narrating every frame.
  const stats = setInterval(() => {
    if (framesSent === 0 && framesDropped === 0) return;
    const fps = (framesSent / 30).toFixed(1);
    const dropped = framesDropped > 0 ? `, dropped ${framesDropped} frame(s) to congestion` : '';
    opts.log?.(
      `[webrtc] streaming at ${fps} fps (interval ~${clock.intervalMs.toFixed(0)} ms, max gap ${maxGapMs} ms, queue peak ${queuePeak} pkts${dropped})${memorySuffix()}`,
    );
    framesSent = 0;
    framesDropped = 0;
    queuePeak = 0;
    maxGapMs = 0;
  }, 30_000);
  stats.unref?.();

  // The feed needs holding open, not just consuming — this is what starved the first hardware
  // streams down to single-digit fps and 30-second gaps:
  // - A battery camera's shared source runs a ~45 s budget and AUTO-STOPS the pull unless a
  //   consumer extends it. Someone with a connected peer is exactly the consumer that should.
  // - A feed can stop under the session anyway (budget missed, station hiccup, cameras the SDK
  //   documents as simply going quiet). The phone is still connected and waiting; reopen the feed
  //   under it rather than letting the picture starve until the player gives up and re-offers.
  // A camera that dies right back after each reopen is genuinely refusing to stream — after three
  // consecutive fast deaths the session closes honestly instead of hammering the station.
  const FAST_STOP_MS = 5000;
  const MAX_FAST_STOPS = 3;
  let openedAt = Date.now();
  let fastStops = 0;
  let reopening = false;
  const reopen = async (): Promise<void> => {
    if (closed || reopening) return;
    reopening = true;
    const livedMs = Date.now() - openedAt;
    fastStops = livedMs < FAST_STOP_MS ? fastStops + 1 : 0;
    if (fastStops >= MAX_FAST_STOPS) {
      opts.error?.(`[webrtc] the live feed died ${fastStops} times in a row right after opening; giving up`);
      await close();
      return;
    }
    opts.log?.(`[webrtc] live feed stopped after ${Math.round(livedMs / 1000)} s while watched; reopening`);
    try {
      const next = await opts.open();
      if (closed) {
        next.stop();
        return;
      }
      stream = next;
      openedAt = Date.now();
      sawKeyframe = false; // rejoin the new feed at a keyframe, never mid-GOP
      attach(next);
    } catch (err) {
      opts.error?.('[webrtc] could not reopen the live feed', err);
      await close();
    } finally {
      reopening = false;
    }
  };
  const attach = (s: LiveSource): void => {
    s.on('video', sendFrame);
    s.on('error', (err) => opts.error?.('[webrtc] live stream', err));
    s.on('budget', (notice) => {
      opts.log?.('[webrtc] battery budget extended — a viewer is connected');
      notice.extend();
    });
    s.on('stop', () => void reopen());
  };
  let lastAliveAt = Date.now();
  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    clearInterval(sweeper);
    clearInterval(stats);
    sendQueue.length = 0;
    try {
      stream?.stop();
    } catch {
      /* best effort on the way out */
    }
    try {
      await pc.close();
    } catch {
      /* likewise */
    }
    opts.onClose?.();
    opts.log?.(`[webrtc] session closed${memorySuffix()}`);
  };

  const idleMs = opts.idleMs ?? DEFAULT_IDLE_MS;
  const sweeper = setInterval(() => {
    // A connected peer IS the liveness signal: the phone's ICE consent checks keep the connection
    // up only while the player exists, and connectionStateChange below catches its departure. The
    // idle clock therefore only runs against sessions that are not (or no longer) connected —
    // hardware proved Homey's keep-alive events cannot be relied on to feed it (none ever arrived,
    // and every watched stream died at exactly idleMs + one sweep).
    if (pc.connectionState === 'connected') {
      lastAliveAt = Date.now();
      return;
    }
    if (Date.now() - lastAliveAt >= idleMs) void close();
  }, Math.max(1000, Math.floor(idleMs / 3)));
  sweeper.unref?.();

  // ICE separately from the peer: `checking` that never reaches `connected` is a viewer that cannot
  // reach this host's candidates, which the peer-level state alone does not tell apart from a viewer
  // that never applied the answer.
  pc.iceConnectionStateChange.subscribe((state) => opts.log?.(`[webrtc] ice ${state}`));

  // The peer knows when the player is gone faster than the keep-alive does.
  pc.connectionStateChange.subscribe((state) => {
    opts.log?.(`[webrtc] connection ${state}${memorySuffix()}`);
    if (state === 'failed' || state === 'closed' || state === 'disconnected') void close();
  });

  void opts
    .open()
    .then((opened) => {
      if (closed) {
        opened.stop();
        return;
      }
      stream = opened;
      openedAt = Date.now();
      attach(opened);
      opts.log?.('[webrtc] camera feed open');
    })
    .catch((err: unknown) => {
      opts.error?.('[webrtc] could not open the camera feed', err);
      void close();
    });

  return {
    answerSdp,
    get closed() {
      return closed;
    },
    keepAlive: () => {
      lastAliveAt = Date.now();
    },
    close,
  };
}
