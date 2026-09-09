import { test } from 'vitest';
import assert from 'node:assert/strict';
import { probeChildAccounting } from '../lib/child-probe.js';

/**
 * The probe's own behaviour, not its verdict — the verdict only exists on a Homey.
 *
 * What is worth pinning is that it cannot hurt the app it is diagnosing, and that it reports what it
 * TRIED as well as what worked. The first run of this probe answered `spawn ENOENT` for
 * `process.execPath` and stopped there, which reads as "the platform refuses children" and is not what
 * it means: Node reports its own binary at a path that does not resolve inside the app's namespace. A
 * survey that names each candidate and its errno is the difference between a result and a dead end.
 */
test('a probe reports what it tried, and always resolves', async () => {
  const lines: string[] = [];
  await probeChildAccounting(1, (message) => lines.push(message), { holdMs: 150, settleMs: 50 });
  const log = lines.join('\n');

  assert.match(log, /BEFORE/, 'no baseline reading');
  assert.match(log, /execPath/, 'the survey must say which path Node reports for itself');
  assert.match(log, /\bsh\b/, 'a shell separates "cannot spawn Node" from "cannot spawn"');
  // Every candidate reports an outcome, not silence — an unreported attempt is the failure mode this
  // test exists for.
  assert.ok(
    lines.filter((l) => /\((\/|node|sh)/.test(l)).length >= 4,
    `too few candidates reported:\n${log}`,
  );
});

test('an absurd size is clamped rather than honoured', async () => {
  const lines: string[] = [];
  await probeChildAccounting(100_000, (message) => lines.push(message), { holdMs: 150, settleMs: 50 });

  // This host runs Node, so the hold starts; a host where it does not says so instead, and both are
  // legitimate. What must never happen is 100 GB reaching a spawn.
  const log = lines.join('\n');
  assert.doesNotMatch(log, /holding 100000 MB/, 'a settings field is a text box');
  if (/is holding/.test(log)) assert.match(log, /holding 30 MB/, 'clamped to MAX_MB');
});
