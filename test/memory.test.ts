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

test('losing libuv RSS falls back to /proc, which is the Homey case, and never throws', () => {
  // Homey Pro throws `ENOENT: uv_resident_set_memory` from process.memoryUsage(). The app crashed at
  // a MEASURED heap+external of ~35 MB against a 120 MB platform limit, so most of what that limit
  // counts is invisible to V8 — RSS is the only number that would show it, and giving up on the
  // first failed API is what left the crash unexplained. `/proc/self/statm` is the same fact read as
  // a file.
  const real = process.memoryUsage;
  resetMemoryProbe();
  try {
    process.memoryUsage = (() => {
      throw Object.assign(new Error('ENOENT: no such file or directory, uv_resident_set_memory'), { code: 'ENOENT' });
    }) as typeof process.memoryUsage;

    const reading = memory();
    // Never throws either way; whether RSS is present depends on the host having /proc.
    assert.equal(typeof reading.heapMb, 'number');
    assert.equal(typeof reading.externalMb, 'number');
    if (reading.rssMb !== undefined) {
      assert.ok(reading.rssMb > 0, 'the /proc fallback read a real number');
      assert.match(memorySuffix(), / — memory: rss \d+ MB, heap \d+ MB, video \d+ MB/);
    } else {
      assert.ok(memoryUnavailable());
      assert.match(memorySuffix(), / — memory: heap \d+ MB, video \d+ MB/);
    }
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
