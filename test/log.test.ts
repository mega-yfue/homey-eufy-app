import { test } from 'vitest';
import assert from 'node:assert/strict';
import { isLogger, sdkLogArg, writeUnprefixed } from '../lib/log.js';

/** A logger that records what it was handed, and optionally refuses to take it. */
function sink(name: string, lines: string[][], refuse = false) {
  const take = (level: string) => (...args: unknown[]) => {
    if (refuse) throw new Error('this logger is not taking lines');
    lines.push([`${name}.${level}`, ...args.map(String)]);
  };
  return { log: take('log'), error: take('error') };
}

test('a line goes through the app, which has no prefix chain in front of it', () => {
  const lines: string[][] = [];
  const app = sink('app', lines);
  const own = sink('own', lines);
  writeUnprefixed('log', app, own, ['[Hall]', 'adding capability volume_mute']);
  writeUnprefixed('error', app, own, ['[Hall]', 'could not add it']);
  assert.deepEqual(lines, [
    ['app.log', '[Hall]', 'adding capability volume_mute'],
    ['app.error', '[Hall]', 'could not add it'],
  ]);
});

test('a line falls back to the caller\'s own logger before the app is there', () => {
  // `this.homey.app` is genuinely absent for a moment during startup, and the lines written in that
  // window — a driver binding its Flow cards, a device coming up — are the ones worth having.
  const lines: string[][] = [];
  const own = sink('own', lines);
  for (const missing of [undefined, null, {}, 'not a logger', { log: 1, error: 2 }]) {
    writeUnprefixed('log', missing, own, ['[camera]', 'starting']);
  }
  assert.equal(lines.length, 5);
  assert.ok(lines.every(([via]) => via === 'own.log'));
});

test('a logger that refuses a line does not take the line down with it', () => {
  // These run inside catch blocks. A throw from the logger turns an error being reported into an
  // error being raised, which is how a device stops coming up because it tried to say why.
  const lines: string[][] = [];
  const own = sink('own', lines);
  writeUnprefixed('error', sink('app', lines, true), own, ['[Hall]', 'the reason']);
  assert.deepEqual(lines, [['own.error', '[Hall]', 'the reason']]);
});

test('only something that can take both levels counts as a logger', () => {
  assert.equal(isLogger(null), false);
  assert.equal(isLogger(undefined), false);
  assert.equal(isLogger({}), false);
  assert.equal(isLogger({ log: () => {} }), false, 'error is missing');
  assert.equal(isLogger({ error: () => {} }), false, 'log is missing');
  assert.equal(isLogger({ log: () => {}, error: () => {} }), true);
});

test('an SDK record is one line, and the account id is masked wherever it stands', () => {
  const id = 'ab'.repeat(20);
  const record = { phase: 'station-resolved', source: 'station', detail: { level: 2, encrypted: true, attempts: [1, 2, 3] }, user: id, waitedMs: 1200 };
  const line = String(sdkLogArg(record));
  assert.ok(!line.includes('\n'), line);
  assert.match(line, /station-resolved.*level: 2.*<account>.*1200/);
  assert.equal(sdkLogArg(`[mega] restored persisted session for ${id}`), '[mega] restored persisted session for <account>');
  const err = new Error('kept with its stack');
  assert.equal(sdkLogArg(err), err);
});
