import { test } from 'vitest';
import assert from 'node:assert/strict';
import { RepeatFilter, liveTraceIdentity } from '../lib/log-repeat.js';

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

test('live traces of different phases or sources are different lines; one phase repeating for one source is held', () => {
  const log = filter({ windowMs: 1000 });
  const trace = (phase: string, source = 'station-1') => liveTraceIdentity([{ phase, source }]);
  assert.equal(log.admit('[sdk] [live] start trace', ...trace('lookup-channels')), '[sdk] [live] start trace');
  assert.equal(log.admit('[sdk] [live] start trace', ...trace('session-path')), '[sdk] [live] start trace');
  assert.equal(log.admit('[sdk] [live] start trace', ...trace('session-path', 'station-2')), '[sdk] [live] start trace');
  assert.equal(log.admit('[sdk] [live] start trace', ...trace('session-path')), undefined);
});
