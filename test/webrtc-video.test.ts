import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { answerOffer } from '../lib/webrtc-video.js';
import type { LiveFrame, LiveSource } from '../lib/snapshot.js';

const KEYFRAME = readFileSync('test/fixtures/baseline-keyframe.h264');

function fakeLive() {
  const listeners = new Map<string, ((arg: never) => void)[]>();
  let stopped = 0;
  const source: LiveSource = {
    stop: () => void (stopped += 1),
    on(event: string, listener: (arg: never) => void) {
      listeners.set(event, [...(listeners.get(event) ?? []), listener]);
      return source;
    },
  } as LiveSource;
  return {
    source,
    stopped: () => stopped,
    emit(event: string, arg?: unknown) {
      for (const l of listeners.get(event) ?? []) (l as (a?: unknown) => void)(arg);
    },
    frame(frame: LiveFrame) {
      for (const l of listeners.get('video') ?? []) (l as (f: LiveFrame) => void)(frame);
    },
  };
}

test('a real offer is answered, and the camera frames arrive as RTP at the other peer', async () => {
  // The other side is a REAL werift peer playing Homey's role: it makes the offer, we answer, and
  // the assertion is packets arriving over an actual loopback ICE+DTLS connection — not a mock of
  // one. This is as close to the phone as a test gets without a phone.
  const { RTCPeerConnection, RTCRtpCodecParameters } = await import('werift');
  const h264 = new RTCRtpCodecParameters({
    mimeType: 'video/H264',
    clockRate: 90000,
    rtcpFeedback: [{ type: 'nack' }, { type: 'nack', parameter: 'pli' }],
    parameters: 'packetization-mode=1;profile-level-id=42e01f;level-asymmetry-allowed=1',
  });
  // Phone-shaped, not minimal: a real offer carries several video codecs, an audio m-line for
  // talkback, and a datachannel. A video-only answerer failed this exact shape with "negotiate
  // codecs failed", which the tile renders as "stream unavailable".
  const vp8 = new RTCRtpCodecParameters({ mimeType: 'video/VP8', clockRate: 90000 });
  const opus = new RTCRtpCodecParameters({ mimeType: 'audio/opus', clockRate: 48000, channels: 2 });
  const player = new RTCPeerConnection({
    codecs: { video: [vp8, h264], audio: [opus] },
    iceAdditionalHostAddresses: ['127.0.0.1'],
  });
  player.createDataChannel('control');
  const received: number[] = [];
  const gotPackets = new Promise<void>((resolve) => {
    player.onTransceiverAdded.subscribe((t) => {
      t.onTrack.subscribe((track) => {
        track.onReceiveRtp.subscribe((rtp) => {
          received.push(rtp.payload.length);
          if (received.length >= 3) resolve();
        });
      });
    });
  });
  player.addTransceiver('video', { direction: 'recvonly' });
  player.addTransceiver('audio', { direction: 'recvonly' });
  await player.setLocalDescription(await player.createOffer());

  const live = fakeLive();
  const session = await answerOffer(player.localDescription!.sdp, {
    open: async () => live.source,
    idleMs: 60_000,
  });
  // The shape Chrome enforces, pinned: every m-line answered on a REAL port. werift's default for
  // an unfulfilled audio line is port 0 while its mid stays in a=group:BUNDLE, and Chrome rejects
  // the whole answer over that contradiction — which on the phone read as "stream unavailable".
  assert.doesNotMatch(session.answerSdp, /^m=audio 0 /m, 'a rejected audio line breaks the bundle');
  assert.match(session.answerSdp, /m=audio/, 'the audio m-line is answered, not dropped');
  await player.setRemoteDescription({ type: 'answer', sdp: session.answerSdp });

  // Wait for the peers to actually connect before sending.
  await new Promise<void>((resolve) => {
    if (player.connectionState === 'connected') return resolve();
    player.connectionStateChange.subscribe((s) => s === 'connected' && resolve());
  });

  // A delta before the first keyframe must NOT be sent; then the keyframe opens the stream.
  live.frame({ keyframe: false, data: Buffer.from([0, 0, 0, 1, 0x41, 0x9a, 0x21]) });
  const pump = setInterval(() => live.frame({ keyframe: true, data: KEYFRAME }), 30);
  await Promise.race([
    gotPackets,
    new Promise((_, reject) => setTimeout(() => reject(new Error('no RTP arrived')), 10_000)),
  ]).finally(() => clearInterval(pump));

  assert.ok(received.length >= 3, `packets arrived (${received.length})`);
  assert.ok(
    received.every((len) => len <= 1200),
    'every payload respected the MTU budget',
  );

  await session.close();
  assert.equal(live.stopped(), 1, 'closing the session released the camera');
  await player.close();
}, 30_000);

test('closing is idempotent and the keep-alive timer does not pin the process', async () => {
  const { RTCPeerConnection, RTCRtpCodecParameters } = await import('werift');
  const player = new RTCPeerConnection({
    codecs: {
      video: [
        new RTCRtpCodecParameters({
          mimeType: 'video/H264',
          clockRate: 90000,
          parameters: 'packetization-mode=1;profile-level-id=42e01f;level-asymmetry-allowed=1',
        }),
      ],
    },
    iceAdditionalHostAddresses: ['127.0.0.1'],
  });
  player.addTransceiver('video', { direction: 'recvonly' });
  await player.setLocalDescription(await player.createOffer());

  const live = fakeLive();
  let closes = 0;
  const session = await answerOffer(player.localDescription!.sdp, {
    open: async () => live.source,
    onClose: () => void (closes += 1),
  });
  await session.close();
  await session.close();
  assert.equal(live.stopped(), 1);
  assert.equal(closes, 1, 'onClose fired other than exactly once');
  await player.close();
}, 15_000);

test('a connected session outlives idleMs without a single keep-alive', async () => {
  // The hardware failure this pins: Homey never delivered keep-alive events, so an idle timer fed
  // only by them closed every WATCHED stream at exactly idleMs + one sweep (60.0 s on the dot in
  // the logs). A connected peer is its own liveness signal; the idle reaper must not touch it.
  const { RTCPeerConnection, RTCRtpCodecParameters } = await import('werift');
  const player = new RTCPeerConnection({
    codecs: {
      video: [
        new RTCRtpCodecParameters({
          mimeType: 'video/H264',
          clockRate: 90000,
          parameters: 'packetization-mode=1;profile-level-id=42e01f;level-asymmetry-allowed=1',
        }),
      ],
    },
    iceAdditionalHostAddresses: ['127.0.0.1'],
  });
  player.addTransceiver('video', { direction: 'recvonly' });
  await player.setLocalDescription(await player.createOffer());

  const live = fakeLive();
  const session = await answerOffer(player.localDescription!.sdp, {
    open: async () => live.source,
    idleMs: 1200, // sweep every second; three sweeps land inside the wait below
  });
  await player.setRemoteDescription({ type: 'answer', sdp: session.answerSdp });
  await new Promise<void>((resolve) => {
    if (player.connectionState === 'connected') return resolve();
    player.connectionStateChange.subscribe((s) => s === 'connected' && resolve());
  });

  await new Promise((r) => setTimeout(r, 3500));
  assert.equal(session.closed, false, 'a connected session must not be idle-reaped');

  await session.close();
  assert.equal(session.closed, true);
  assert.equal(live.stopped(), 1);
  await player.close();
}, 30_000);

test('a session that never connects is reaped at idleMs', async () => {
  const { RTCPeerConnection, RTCRtpCodecParameters } = await import('werift');
  const player = new RTCPeerConnection({
    codecs: {
      video: [
        new RTCRtpCodecParameters({
          mimeType: 'video/H264',
          clockRate: 90000,
          parameters: 'packetization-mode=1;profile-level-id=42e01f;level-asymmetry-allowed=1',
        }),
      ],
    },
    iceAdditionalHostAddresses: ['127.0.0.1'],
  });
  player.addTransceiver('video', { direction: 'recvonly' });
  await player.setLocalDescription(await player.createOffer());

  const live = fakeLive();
  // The answer is never applied at the player: the peer stays connecting forever, which is the
  // phone-walked-away-mid-handshake case the reaper exists for.
  const session = await answerOffer(player.localDescription!.sdp, {
    open: async () => live.source,
    idleMs: 1200,
  });
  const deadline = Date.now() + 10_000;
  while (!session.closed && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  assert.equal(session.closed, true, 'an unconnected session must reap itself');
  assert.equal(live.stopped(), 1, 'the reap released the camera');
  await player.close();
}, 15_000);

test('the answer does not wait for the camera, and a camera that cannot be opened closes the session', async () => {
  // A P2P connect can outlast the player's wait for its answer, so the answer comes first.
  const { RTCPeerConnection, RTCRtpCodecParameters } = await import('werift');
  const player = new RTCPeerConnection({
    codecs: {
      video: [
        new RTCRtpCodecParameters({
          mimeType: 'video/H264',
          clockRate: 90000,
          parameters: 'packetization-mode=1;profile-level-id=42e01f;level-asymmetry-allowed=1',
        }),
      ],
    },
    iceAdditionalHostAddresses: ['127.0.0.1'],
  });
  player.addTransceiver('video', { direction: 'recvonly' });
  await player.setLocalDescription(await player.createOffer());

  let fail!: (err: Error) => void;
  const opening = new Promise<LiveSource>((_, reject) => (fail = reject));
  const errors: unknown[][] = [];
  let closed = 0;
  const session = await answerOffer(player.localDescription!.sdp, {
    open: () => opening,
    error: (...args) => void errors.push(args),
    onClose: () => void (closed += 1),
  });
  assert.match(session.answerSdp, /^v=0/, 'no answer before the camera opened');
  assert.equal(session.closed, false);

  fail(new Error('P2P connect timeout'));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(session.closed, true, 'a session whose camera never opened stayed up');
  assert.equal(closed, 1);
  assert.ok(errors.some((e) => String(e[0]).includes('could not open the camera feed')), 'the failure was not logged');
  await player.close();
}, 15_000);

test('the SDP is extracted from whichever shape the platform hands over', async () => {
  const { extractSdp } = await import('../lib/webrtc-video.js');
  const sdp = 'v=0\r\no=- 0 0 IN IP4 0.0.0.0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n';
  // Every shape seen in the wild or plausible from the docs; the hardware run proved the first
  // guess ({ offerSdp }) is not what at least one firmware sends.
  assert.equal(extractSdp({ offerSdp: sdp }), sdp);
  assert.equal(extractSdp({ offer: sdp }), sdp);
  assert.equal(extractSdp({ sdp }), sdp);
  assert.equal(extractSdp({ offer: { sdp, type: 'offer' } }), sdp);
  assert.equal(extractSdp(sdp), sdp);
  // And the honest misses: no SDP is a clear undefined, never a crash.
  assert.equal(extractSdp(undefined), undefined);
  assert.equal(extractSdp({}), undefined);
  assert.equal(extractSdp({ offerSdp: 42 }), undefined);
  assert.equal(extractSdp('not an sdp'), undefined);
});

test('a non-SDP offer fails with one honest error, not two crashes deep', async () => {
  await assert.rejects(
    // The hardware failure mode: undefined reached answerOffer, setRemoteDescription threw on it,
    // and the m-lines diagnostic then crashed on the same undefined.
    answerOffer(undefined as unknown as string, { open: async () => fakeLive().source }),
    /not an SDP/,
  );
});

test('the cadence clock turns bursty arrivals into smooth timestamps', async () => {
  const { CadenceClock } = await import('../lib/webrtc-video.js');
  const clock = new CadenceClock(15);
  // The camera's true cadence is 15 fps, but P2P delivers three frames at once every 200 ms — the
  // exact arrival pattern that, stamped directly, renders as burst-freeze-burst stutter.
  const outputs: number[] = [];
  for (let burst = 0; burst < 50; burst += 1) {
    const at = burst * 200;
    outputs.push(clock.at(at), clock.at(at + 1), clock.at(at + 2));
  }
  // After warmup, consecutive media times step by roughly one real frame interval (66.7 ms) — never
  // by the ~0 ms the arrivals within a burst show.
  const settled = outputs.slice(30);
  for (let i = 1; i < settled.length; i += 1) {
    const step = settled[i] - settled[i - 1];
    assert.ok(step > 25 && step < 140, `smooth steps, got ${step.toFixed(1)} ms`);
  }
  // And the clock stays anchored: media time cannot drift away from wall time into growing latency.
  const lastArrival = 49 * 200 + 2;
  assert.ok(Math.abs(outputs[outputs.length - 1] - lastArrival) < 400, 'anchored to wall clock');

  // A stream pause is a restart, not something to smooth: the clock snaps.
  const resumed = clock.at(lastArrival + 30_000);
  assert.equal(resumed, lastArrival + 30_000);
});

test('the cadence clock never snaps inside a run-and-stall stream', async () => {
  // The delivery pattern the hardware log settled: runs of frames ~41 ms apart separated by
  // stalls beyond half a second, averaging ~70 ms per frame (the "interval ~41 ms" at 14.2 fps
  // line). The first clock excluded the stalls from its rate estimate, ticked at run speed,
  // drifted behind through every stall, and snapped when the drift crossed a threshold — a
  // timestamp discontinuity per stall cycle, which the player rendered as a stuck stream.
  const { CadenceClock } = await import('../lib/webrtc-video.js');
  const clock = new CadenceClock(15);
  const outputs: number[] = [];
  const arrivals: number[] = [];
  for (let cycle = 0; cycle < 60; cycle += 1) {
    const runStart = cycle * 1120; // 16 frames per 1120 ms: 41 ms inside the run, 70 ms on average
    for (let i = 0; i < 16; i += 1) {
      const at = runStart + i * 41;
      arrivals.push(at);
      outputs.push(clock.at(at));
    }
  }
  const interval = clock.intervalMs;
  assert.ok(interval > 55 && interval < 90, `the estimate includes the stalls (got ${interval.toFixed(1)} ms)`);
  const settled = outputs.slice(60);
  for (let i = 1; i < settled.length; i += 1) {
    const step = settled[i] - settled[i - 1];
    // Every step stays inside the slew clamp — no ~0 ms burst steps and, above all, no snap.
    assert.ok(step >= interval / 3 && step <= interval * 2.5, `no discontinuity, got ${step.toFixed(1)} ms`);
  }
  // Bounded offset: the clock neither falls behind the stream nor runs ahead of it.
  const offsets = outputs.map((o, i) => arrivals[i] - o).slice(60);
  assert.ok(Math.max(...offsets.map(Math.abs)) < 600, 'offset from wall clock stays bounded');
});

test('the session holds the camera feed open: budget extended, stops reopened, a dead feed given up on', async () => {
  // What starved the hardware streams to single-digit fps: a battery camera's shared source runs a
  // ~45 s budget and auto-stops the pull unless a consumer extends it, and the WebRTC session
  // subscribed to neither `budget` nor `stop` — the feed died under a connected phone.
  const { RTCPeerConnection, RTCRtpCodecParameters } = await import('werift');
  const player = new RTCPeerConnection({
    codecs: {
      video: [
        new RTCRtpCodecParameters({
          mimeType: 'video/H264',
          clockRate: 90000,
          parameters: 'packetization-mode=1;profile-level-id=42e01f;level-asymmetry-allowed=1',
        }),
      ],
    },
    iceAdditionalHostAddresses: ['127.0.0.1'],
  });
  player.addTransceiver('video', { direction: 'recvonly' });
  await player.setLocalDescription(await player.createOffer());

  const lives: ReturnType<typeof fakeLive>[] = [];
  const session = await answerOffer(player.localDescription!.sdp, {
    open: async () => {
      const live = fakeLive();
      lives.push(live);
      return live.source;
    },
  });
  const settle = () => new Promise((r) => setTimeout(r, 20));

  // A budget notice is extended — a viewer is connected, the pull must not auto-stop.
  let extended = 0;
  lives[0].emit('budget', { extend: () => void (extended += 1) });
  assert.equal(extended, 1, 'the battery budget is extended while watched');

  // The feed stopping under the session reopens it rather than starving the viewer.
  lives[0].emit('stop');
  await settle();
  assert.equal(lives.length, 2, 'a stopped feed is reopened');
  assert.equal(session.closed, false);

  // But a feed that dies right back after every reopen is a camera refusing to stream: after three
  // consecutive fast deaths the session closes honestly instead of hammering the station.
  lives[1].emit('stop');
  await settle();
  lives[2]?.emit('stop');
  await settle();
  assert.equal(session.closed, true, 'repeated instant deaths close the session');
  assert.equal(lives.length, 3, 'no fourth reopen after giving up');

  await player.close();
}, 15_000);
