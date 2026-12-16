import { test } from 'vitest';
import assert from 'node:assert/strict';
import { RepeatFilter, traceKey } from '../lib/log-repeat.js';

/** A filter on a clock the spec moves, so a five-minute window costs no time to test. */
function filter(options: { windowMs?: number; capacity?: number } = {}) {
  let clock = 0;
  const repeats = new RepeatFilter({ ...options, now: () => clock });
  return {
    admit: (message: string, ...args: unknown[]) => repeats.admit(message, args),
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

test('the first line goes out and its repeats are held', () => {
  const log = filter({ windowMs: 1000 });
  assert.equal(log.admit('[smqtt] reconnecting'), '[smqtt] reconnecting');
  log.advance(11);
  assert.equal(log.admit('[smqtt] reconnecting'), undefined);
  log.advance(11);
  assert.equal(log.admit('[smqtt] reconnecting'), undefined);
});

test('once the window passes, one line goes out carrying what was held behind it', () => {
  const log = filter({ windowMs: 1000 });
  log.admit('[smqtt] reconnecting');
  for (let i = 0; i < 4; i++) {
    log.advance(100);
    log.admit('[smqtt] reconnecting');
  }
  log.advance(1000);
  const line = log.admit('[smqtt] reconnecting');
  assert.match(String(line), /^\[smqtt\] reconnecting \(and 4 more like it in the last \d+s\)$/);

  // And the count starts again, rather than accumulating for the life of the app.
  log.advance(1000);
  assert.equal(log.admit('[smqtt] reconnecting'), '[smqtt] reconnecting', 'a lone repeat needs no count');
});

test('a different line is never held behind another', () => {
  const log = filter({ windowMs: 1000 });
  assert.equal(log.admit('[smqtt] reconnecting'), '[smqtt] reconnecting');
  assert.equal(log.admit('[p2p] station unreachable'), '[p2p] station unreachable');
  assert.equal(log.admit('[smqtt] reconnecting'), undefined, 'the first line is still held');
});

test('arguments take part in what counts as the same line', () => {
  const log = filter({ windowMs: 1000 });
  assert.equal(log.admit('login failed', 'captcha'), 'login failed');
  assert.equal(log.admit('login failed', 'captcha'), undefined);
  assert.equal(log.admit('login failed', 'wrong password'), 'login failed', 'a different reason is a different line');
});

test('the tracked set is bounded, and evicts by how recently a line was seen', () => {
  const log = filter({ windowMs: 1000, capacity: 2 });
  log.admit('a');
  log.admit('b');
  assert.equal(log.admit('a'), undefined, 'both are tracked');
  // `a` was just seen, so admitting a third line evicts `b` rather than `a`.
  log.admit('c');
  assert.equal(log.admit('a'), undefined, 'the line seen most recently is kept');
  assert.equal(log.admit('b'), 'b', 'the evicted line is logged afresh rather than lost');
});

test('trace records are told apart by step and station, and still collapse when both match', () => {
  const repeats = new RepeatFilter({ windowMs: 1000, now: () => 0 });
  const admit = (record: object) => repeats.admit('[live] start trace', traceKey([record]));

  assert.equal(admit({ phase: 'station-resolved', source: 'station-1' }), '[live] start trace');
  assert.equal(admit({ phase: 'station-resolved', source: 'station-1', channel: 3 }), undefined, 'same step, same station');
  assert.equal(admit({ phase: 'session-unreachable', source: 'station-1', waitedMs: 15000 }), '[live] start trace');
  assert.equal(admit({ phase: 'station-resolved', source: 'station-2' }), '[live] start trace');
});

test('diagnostics under one message are told apart by what went wrong', () => {
  const repeats = new RepeatFilter({ windowMs: 1000, now: () => 0 });
  const admit = (record: object) => repeats.admit('candidate failed', traceKey([record]));

  assert.equal(admit({ class: 'invalid-image', observedAt: 1 }), 'candidate failed');
  assert.equal(admit({ class: 'invalid-image', observedAt: 2 }), undefined, 'same failure');
  assert.equal(admit({ class: 'invalid-image', format: 'v8' }), 'candidate failed');
  assert.equal(admit({ class: 'download-failed', cause: 'url-not-allowed' }), 'candidate failed');
  assert.equal(admit({ class: 'download-failed', cause: 'timeout' }), 'candidate failed');
});

test('a trace with no record beside it is keyed like any other line', () => {
  assert.deepEqual(traceKey(['plain', 1]), ['plain', 1]);
  assert.deepEqual(traceKey([]), []);
});
