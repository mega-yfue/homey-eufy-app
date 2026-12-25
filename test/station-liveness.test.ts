import { test } from 'vitest';
import assert from 'node:assert/strict';
import { answersForItself, ownsItsSession, stationProof } from '../lib/station-liveness.js';
import { lastAlive, reachability } from '../lib/availability.js';

const HOUR = 3_600_000;
const NOW = 1_700_000_000_000;
const HB = 'T8030P0000000000';

const sessions = (entries: Record<string, boolean>) =>
  new Map(Object.entries(entries).map(([k, isConnected]) => [k, { isConnected }]));

test('an open P2P session to the station is proof it is up, dated now', () => {
  const proof = stationProof(HB, sessions({ [HB]: true }), [], NOW);
  assert.deepEqual(proof, { source: 'p2p', ms: NOW });
});

test('a session the station holds for an extra camera counts as its own', () => {
  // A station serving two cameras at once files the second under `<stationSn>#live:<channel>`; that
  // session runs over the same station.
  const proof = stationProof(HB, sessions({ [`${HB}#live:1`]: true }), [], NOW);
  assert.deepEqual(proof, { source: 'p2p', ms: NOW });
});

test('a session that is open but not connected proves nothing', () => {
  assert.equal(stationProof(HB, sessions({ [HB]: false }), [], NOW), undefined);
});

test("another station's session never vouches for this one", () => {
  assert.equal(stationProof(HB, sessions({ T8010P0000000001: true }), [], NOW), undefined);
});

test('a camera the station covers vouches for it with its own last report', () => {
  const proof = stationProof(
    HB,
    undefined,
    [
      { sn: 'CAM1', stationSn: HB, lastSeenMs: NOW - 5 * HOUR },
      { sn: 'CAM2', stationSn: HB, lastSeenMs: NOW - 10 * 60_000 }, // newest
    ],
    NOW,
  );
  assert.deepEqual(proof, { source: 'relayed', ms: NOW - 10 * 60_000 });
});

test('a device on a different station is ignored', () => {
  const covered = [{ sn: 'CAM1', stationSn: 'T8010P0000000001', lastSeenMs: NOW }];
  assert.equal(stationProof(HB, undefined, covered, NOW), undefined);
});

test('a station can never vouch for itself', () => {
  // Its own stamp is the one being corroborated; letting it in would make every station permanently
  // available, which is worse than the bug this module fixes.
  const covered = [{ sn: HB, stationSn: HB, lastSeenMs: NOW }];
  assert.equal(stationProof(HB, undefined, covered, NOW), undefined);
});

test('a live session outranks a stale relayed report', () => {
  const proof = stationProof(
    HB,
    sessions({ [HB]: true }),
    [{ sn: 'CAM1', stationSn: HB, lastSeenMs: NOW - 20 * HOUR }],
    NOW,
  );
  assert.deepEqual(proof, { source: 'p2p', ms: NOW });
});

test('a relayed report stamped in the future is clamped, not trusted', () => {
  const proof = stationProof(HB, undefined, [{ sn: 'CAM1', stationSn: HB, lastSeenMs: NOW + HOUR }], NOW);
  assert.deepEqual(proof, { source: 'relayed', ms: NOW });
});

test('an unusable stamp on a covered device is skipped, not read as the epoch', () => {
  const covered = [
    { sn: 'CAM1', stationSn: HB, lastSeenMs: NaN },
    { sn: 'CAM2', stationSn: HB },
  ];
  assert.equal(stationProof(HB, undefined, covered, NOW), undefined);
});

test('no evidence at all leaves the decision exactly where it was', () => {
  assert.equal(stationProof(HB, undefined, [], NOW), undefined);
  assert.equal(stationProof(HB, new Map(), [], NOW), undefined);
});

test('a detection from a camera the station covers vouches for it when no cloud stamp moved', () => {
  const covered = [{ sn: 'CAM1', stationSn: HB, lastSeenMs: NOW - 9 * HOUR, detectedMs: NOW - 5 * 60_000 }];
  assert.deepEqual(stationProof(HB, undefined, covered, NOW), { source: 'relayed', ms: NOW - 5 * 60_000 });
});

test('a detection vouches for a station even from a camera with no cloud stamp at all', () => {
  const covered = [{ sn: 'CAM1', stationSn: HB, detectedMs: NOW - 60_000 }];
  assert.deepEqual(stationProof(HB, undefined, covered, NOW), { source: 'relayed', ms: NOW - 60_000 });
});

test('a detection on another station proves nothing about this one', () => {
  const covered = [{ sn: 'CAM1', stationSn: 'T8010P0000000001', detectedMs: NOW }];
  assert.equal(stationProof(HB, undefined, covered, NOW), undefined);
});

test('the bug: a healthy HomeBase whose settings have not moved in a day', () => {
  // What the user sees. The HomeBase's params are settings — a guard mode, a volume — so its
  // `lastSeenMs` is the last time somebody changed one, while the cameras behind it report constantly.
  const settingsChanged = NOW - 30 * HOUR;
  const cameras = [
    { sn: 'CAM1', stationSn: HB, lastSeenMs: NOW - 4 * 60_000 },
    { sn: 'CAM2', stationSn: HB, lastSeenMs: NOW - 9 * 60_000 },
  ];

  // Before: the station's own stamp is 30 hours old against a six-hour budget.
  assert.equal(reachability('station', settingsChanged, NOW).reachable, false);
  // And the cameras it relays are available the whole time, which is what makes it read as a bug.
  assert.equal(reachability('camera', cameras[0].lastSeenMs, NOW).reachable, true);

  // After: either proof carries it.
  const viaCameras = stationProof(HB, undefined, cameras, NOW);
  assert.equal(reachability('station', lastAlive(settingsChanged, viaCameras?.ms), NOW).reachable, true);

  const viaSession = stationProof(HB, sessions({ [HB]: true }), [], NOW);
  assert.equal(reachability('station', lastAlive(settingsChanged, viaSession?.ms), NOW).reachable, true);
});

test('a HomeBase that really is down still goes unavailable', () => {
  // The cameras behind a dead HomeBase cannot reach the cloud either, so nothing vouches for it and
  // the threshold decides exactly as it did before.
  const covered = [{ sn: 'CAM1', stationSn: HB, lastSeenMs: NOW - 30 * HOUR }];
  const proof = stationProof(HB, sessions({ [HB]: false }), covered, NOW);
  assert.equal(reachability('station', lastAlive(NOW - 30 * HOUR, proof?.ms), NOW).reachable, false);
});

test('a standalone camera is its own station, so its own session can vouch for it', () => {
  const CAM = 'T8400P0000000000';
  assert.equal(answersForItself(CAM, 'camera', CAM), true);
  const proof = stationProof(CAM, sessions({ [CAM]: true }), [], NOW);
  assert.deepEqual(proof, { source: 'p2p', ms: NOW });
});

test('a camera behind a HomeBase is not vouched for by the HomeBase session', () => {
  assert.equal(answersForItself('CAM1', 'camera', HB), false);
  assert.equal(answersForItself('CAM1', 'camera', undefined), false);
});

test('a station answers for itself even when its state carries no station key', () => {
  assert.equal(answersForItself(HB, 'station', undefined), true);
});

test('a device owns its session when the SDK keys it under its own serial', () => {
  const SOLO = 'T8000P0000000002';
  const CHILD = 'T8000P0000000001';
  const BASE = 'T8000P0000000000';
  const client = { deviceState: (sn: string) => ({ stationSn: sn === CHILD ? BASE : sn }) };
  assert.equal(ownsItsSession(client, SOLO), true);
  assert.equal(ownsItsSession(client, CHILD), false);
});

test('a device the client has no state for is unknown, not either answer', () => {
  const throwing = {
    deviceState: (): { stationSn: string } => {
      throw new Error('no state');
    },
  };
  assert.equal(ownsItsSession(throwing, 'T8000P0000000002'), undefined);
  assert.equal(ownsItsSession(undefined, 'T8000P0000000002'), undefined);
});

test('a station eufy reports online is up without a P2P session, as an NVR on WebRTC is', () => {
  const quiet = [{ sn: 'T8E00P0000000001', stationSn: HB, lastSeenMs: NOW - 7 * 3_600_000 }];
  assert.deepEqual(stationProof(HB, sessions({}), quiet, NOW, 'true'), { source: 'online', ms: NOW });
});

test('a station eufy reports offline still falls back to what its cameras prove', () => {
  const seen = NOW - 60_000;
  const covered = [{ sn: 'T8E00P0000000001', stationSn: HB, lastSeenMs: seen }];
  assert.deepEqual(stationProof(HB, sessions({}), covered, NOW, 'false'), { source: 'relayed', ms: seen });
});
