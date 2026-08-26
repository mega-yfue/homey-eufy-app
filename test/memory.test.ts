import { test } from 'vitest';
import assert from 'node:assert/strict';
import { memorySuffix, memoryUnavailable, resetMemoryProbe, rssMb } from '../lib/memory.js';

test('memory is reported where the platform answers', () => {
  resetMemoryProbe();
  const mb = rssMb();
  assert.equal(typeof mb, 'number');
  assert.ok(mb! > 0);
  assert.match(memorySuffix(), / — memory \d+ MB/);
});

test('a platform that cannot report memory yields nothing, and never throws', () => {
  // Homey Pro throws `ENOENT: uv_resident_set_memory` — libuv reads RSS out of the process's own
  // /proc entry and the app container has none. An unguarded call there is not a missing number, it
  // is an exception on whatever path asked: it took a media session down mid-open and then killed
  // the app from a timer.
  const real = process.memoryUsage;
  resetMemoryProbe();
  try {
    process.memoryUsage = (() => {
      throw Object.assign(new Error('ENOENT: no such file or directory, uv_resident_set_memory'), { code: 'ENOENT' });
    }) as typeof process.memoryUsage;
    assert.equal(rssMb(), undefined);
    assert.equal(memorySuffix(), '', 'the suffix must be safe to append unconditionally');
    assert.ok(memoryUnavailable());
  } finally {
    process.memoryUsage = real;
    resetMemoryProbe();
  }
});

test('the platform is asked once, not on every call', () => {
  // Retrying costs a throw each time, and a host that cannot report memory will not start being able.
  const real = process.memoryUsage;
  let asked = 0;
  resetMemoryProbe();
  try {
    process.memoryUsage = (() => {
      asked++;
      throw new Error('nope');
    }) as typeof process.memoryUsage;
    for (let i = 0; i < 10; i++) rssMb();
    assert.equal(asked, 1);
  } finally {
    process.memoryUsage = real;
    resetMemoryProbe();
  }
});
