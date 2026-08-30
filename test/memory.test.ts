import { test } from 'vitest';
import assert from 'node:assert/strict';
import { memory, memorySuffix, memoryUnavailable, resetMemoryProbe, rssMb } from '../lib/memory.js';

test('memory is reported where the platform answers', () => {
  resetMemoryProbe();
  const mb = rssMb();
  assert.equal(typeof mb, 'number');
  assert.ok(mb! > 0);
  assert.match(memorySuffix(), / — memory: rss \d+ MB, heap \d+ MB, video \d+ MB/);
});

test('off-heap bytes are what the reading is for — a Buffer must move `video`', () => {
  // Every retained video fragment is a Buffer, and a Buffer is invisible in `used_heap_size`. If this
  // number did not move, the reading would be blind to the one thing that fills a Homey.
  resetMemoryProbe();
  const before = memory().externalMb;
  const held = Buffer.alloc(40 * 1024 * 1024);
  const after = memory().externalMb;
  assert.ok(after - before >= 35, `expected ~40 MB, saw ${after - before}`);
  assert.equal(held.length, 40 * 1024 * 1024); // keep it alive across the reading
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
    assert.ok(memoryUnavailable());
    // And it still reports. The first version answered an empty string here, which left the ONE
    // platform with a memory limit as the one platform with no memory reporting — so an
    // out-of-memory crash had nothing in the log before it. `v8.getHeapStatistics()` asks V8
    // in-process and needs no /proc, so these two numbers are available everywhere.
    const suffix = memorySuffix();
    assert.doesNotMatch(suffix, /rss/, 'no RSS to report here');
    assert.match(suffix, / — memory: heap \d+ MB, video \d+ MB/);
    const reading = memory();
    assert.equal(reading.rssMb, undefined);
    assert.equal(typeof reading.heapMb, 'number');
    assert.equal(typeof reading.externalMb, 'number');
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
