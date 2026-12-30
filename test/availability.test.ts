import { test } from 'vitest';
import assert from 'node:assert/strict';
import { SEEN_INTERVAL_MS, everAlive, lastAlive, reachability, shouldMarkSeen, silenceReason } from '../lib/availability.js';
import { CODECS } from '../lib/routing.js';

const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = 1_700_000_000_000;

test('a device that has never reported is treated as reachable', () => {
  assert.equal(reachability('camera', undefined, NOW).reachable, true);
  assert.equal(reachability('camera', NaN, NOW).reachable, true);
});

test('a battery sensor stays reachable through days of silence', () => {
  // The case this table exists for: an entry sensor is near-silent by design. Flapping it to
  // unavailable after an hour would train people to ignore the state entirely.
  assert.equal(reachability('sensor', NOW - 3 * DAY, NOW).reachable, true);
});

test('a Smart Display is never called unreachable for its silence', () => {
  // Docked, its charge sits at 100 and nothing else in its cloud record moves, so the stamp ages for
  // as long as it stays there. One was called unavailable at 13 days, right after pairing.
  assert.equal(reachability('display', NOW - 13 * DAY, NOW).reachable, true);
  assert.equal(reachability('display', NOW - 365 * DAY, NOW).reachable, true);
});

test('a robot vacuum is never called unreachable for its silence', () => {
  // Docked, it reports nothing, and its cloud stamp does not follow its data points. One was called
  // unavailable at 3 days, half a minute after pairing had shown its state.
  assert.equal(reachability('vacuum', NOW - 3 * DAY, NOW).reachable, true);
  assert.equal(reachability('vacuum', NOW - 365 * DAY, NOW).reachable, true);
});

test('a battery camera or doorbell behind a HomeBase stays reachable through days of quiet', () => {
  // A garage camera that sees no motion: it reports only when it wakes, and its cloud params move
  // only when its charge does, so three silent days is a working camera, not a missing one.
  assert.equal(reachability('camera', NOW - 3 * DAY, NOW).reachable, true);
  assert.equal(reachability('doorbell', NOW - 3 * DAY, NOW).reachable, true);
  assert.equal(reachability('camera', NOW - 8 * DAY, NOW).reachable, false);
});

test('a mains-powered station is called unreachable far sooner than a sensor', () => {
  const silence = 12 * HOUR;
  assert.equal(reachability('station', NOW - silence, NOW).reachable, false);
  assert.equal(reachability('sensor', NOW - silence, NOW).reachable, true);
});

test('silence beyond the budget marks the device unreachable', () => {
  const r = reachability('station', NOW - 7 * HOUR, NOW);
  assert.equal(r.reachable, false);
  assert.ok(r.silentMs > r.budgetMs);
});

test('a clock skew into the future does not report negative silence', () => {
  const r = reachability('camera', NOW + HOUR, NOW);
  assert.equal(r.silentMs, 0);
  assert.equal(r.reachable, true);
});

test('every routable codec has an explicit budget rather than the fallback', () => {
  const fallback = reachability('made-up-codec', NOW - 1, NOW).budgetMs;
  for (const codec of CODECS) {
    const b = reachability(codec, NOW - 1, NOW).budgetMs;
    assert.equal(typeof b, 'number');
    if (['sensor', 'keypad', 'printer', 'tracker', 'care', 'camera', 'doorbell'].includes(codec)) continue; // legitimately the same
    assert.notEqual(b, fallback, `codec "${codec}" is falling through to the default budget`);
  }
});

test('the silence reason reads in hours, then days', () => {
  assert.match(silenceReason(7 * HOUR), /7 hours/);
  assert.match(silenceReason(3 * DAY), /3 days/);
});

test('lastAlive picks the newest usable stamp and ignores the rest', () => {
  assert.equal(lastAlive(NOW - HOUR, NOW - 3 * HOUR), NOW - HOUR);
  assert.equal(lastAlive(undefined, NOW), NOW);
  assert.equal(lastAlive(NaN, Infinity, NOW - HOUR), NOW - HOUR);
  assert.equal(lastAlive(), undefined);
  assert.equal(lastAlive(undefined, NaN), undefined);
});

test('a stamp that falls back to an older one does not withdraw a device just seen', () => {
  // The reported bug, in one sequence: a standalone camera whose cloud record had not moved in days
  // but which reported over its realtime wire several times an hour. Every report published it, and
  // every cloud refresh took it away again — a tile that flapped for as long as it stayed paired.
  const stale = NOW - 10 * DAY;
  let alive = everAlive(undefined, NOW, stale);
  assert.equal(reachability('camera', alive, NOW).reachable, false);

  alive = everAlive(alive, NOW, NOW - MINUTE); // the realtime report
  assert.equal(reachability('camera', alive, NOW).reachable, true);

  alive = everAlive(alive, NOW, stale); // the cloud refresh that dropped it
  assert.equal(reachability('camera', alive, NOW).reachable, true);
});

test('a remembered stamp still ages out when the device stops reporting', () => {
  const alive = everAlive(undefined, NOW, NOW);
  assert.equal(reachability('camera', alive, NOW + HOUR).reachable, true);
  assert.equal(reachability('camera', alive, NOW + 8 * DAY).reachable, false);
});

test('everAlive clamps a stamp from the future rather than remembering it', () => {
  assert.equal(everAlive(undefined, NOW, NOW + DAY), NOW);
  assert.equal(everAlive(NOW + DAY, NOW), NOW);
});

test('everAlive with nothing to remember answers nothing', () => {
  assert.equal(everAlive(undefined, NOW), undefined);
  assert.equal(everAlive(undefined, NOW, NaN), undefined);
});

test('a station with nothing to vouch for it is judged on its own stamp, as before', () => {
  // lastAlive is the only seam between the two: no corroboration must change no behaviour.
  const own = NOW - 7 * HOUR;
  assert.equal(reachability('station', lastAlive(own, undefined), NOW).reachable, false);
});

test('Homey is told a device was seen only on a proof about as fresh as the call', () => {
  assert.equal(shouldMarkSeen(NOW, undefined, NOW), true);
  assert.equal(shouldMarkSeen(NOW - DAY, undefined, NOW), false, 'a day-old cloud stamp is not seen now');
  assert.equal(shouldMarkSeen(undefined, undefined, NOW), false);
});

test('Homey is told at most once per interval', () => {
  assert.equal(shouldMarkSeen(NOW, NOW - MINUTE, NOW), false);
  assert.equal(shouldMarkSeen(NOW, NOW - SEEN_INTERVAL_MS, NOW), true);
});

test('a camera that reported a detection yesterday stays reachable while its cloud stamp is days old', () => {
  // A battery camera whose settings nobody touches: the cloud stamp ages past the budget, but a
  // detection it sent 18 hours ago is the device reporting, and keeps it reachable.
  const cloud = NOW - 10 * DAY;
  const detected = NOW - 18 * HOUR;
  assert.equal(reachability('camera', everAlive(undefined, NOW, cloud), NOW).reachable, false);
  assert.equal(reachability('camera', everAlive(undefined, NOW, cloud, detected), NOW).reachable, true);
});
