import { test } from 'vitest';
import assert from 'node:assert/strict';

/**
 * The coercion that silently broke two settings.
 *
 * Homey reads an unset setting back as `null`, and `Number(null)` is `0` — which `Number.isFinite`
 * accepts. So "unset" arrived as a deliberate zero, pinning the stream cap to 1 and the poll interval
 * to 0 on every install that had never opened the settings page.
 */
function numberSetting(raw: unknown): number | undefined {
  if (raw === null || raw === undefined || raw === '') return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
}

const streamLimit = (raw: unknown): number => {
  const configured = numberSetting(raw);
  return configured === undefined ? 2 : Math.min(6, Math.max(1, Math.round(configured)));
};

test('an unset setting is unset, not zero', () => {
  // Every one of these is how Homey can report "the user never touched this".
  for (const unset of [null, undefined, '']) {
    assert.equal(numberSetting(unset), undefined, JSON.stringify(unset));
    assert.equal(streamLimit(unset), 2, 'the documented default, not the clamp floor');
  }
});

test('a set value is honoured, and clamped to what the hardware can take', () => {
  assert.equal(streamLimit(1), 1);
  assert.equal(streamLimit(4), 4);
  assert.equal(streamLimit('3'), 3);
  assert.equal(streamLimit(99), 6, 'each session is a P2P session and a muxer');
  assert.equal(streamLimit(0), 1, 'a deliberate zero still means "at least one"');
  assert.equal(streamLimit('nonsense'), 2);
});
