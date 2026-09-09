import { test } from 'vitest';
import assert from 'node:assert/strict';
import { probeChildAccounting } from '../lib/child-probe.js';

/**
 * The probe's own behaviour, not its verdict — the verdict only exists on a Homey.
 *
 * What is worth pinning here is that it cannot hurt the app it is diagnosing: it never throws, it
 * clamps the size someone types into a settings field, and it does not leave a child behind. A
 * diagnostic that takes the process down has failed at the one thing it is for.
 */
test('a probe reports its readings and always resolves', async () => {
  const lines: string[] = [];
  await probeChildAccounting(1, (message) => lines.push(message), { holdMs: 150, settleMs: 50 });

  assert.ok(
    lines.some((l) => l.includes('BEFORE')),
    `no baseline reading: ${lines.join(' | ')}`,
  );
  assert.ok(
    lines.some((l) => l.includes('AFTER')),
    `no final reading: ${lines.join(' | ')}`,
  );
});

test('an absurd size is clamped rather than honoured', async () => {
  const lines: string[] = [];
  await probeChildAccounting(100_000, (message) => lines.push(message), { holdMs: 150, settleMs: 50 });

  const held = lines.find((l) => l.includes('is holding'));
  assert.ok(held, `the child never started: ${lines.join(' | ')}`);
  assert.match(held, /holding 30 MB/, 'a settings field is a text box, and 100 GB must not reach spawn');
});
