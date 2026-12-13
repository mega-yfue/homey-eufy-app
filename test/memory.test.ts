import { test } from 'vitest';
import assert from 'node:assert/strict';
import { sampleHeap, MemoryTrail, Reclaim, collector, memory, memorySuffix, memoryUnavailable, resetMemoryProbe, rssMb, trackedMb, useMemorySources } from '../lib/memory.js';

test('memory is reported where the platform answers', () => {
  resetMemoryProbe();
  const mb = rssMb();
  assert.equal(typeof mb, 'number');
  assert.ok(mb! > 0);
  assert.match(memorySuffix(), / — memory: rss \d+ MB, (container [\d/]+ MB, )?heap \d+ MB, video \d+ MB/);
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
  // a MEASURED heap+external of ~35 MB against a 150 MB warning limit (Athom: Homey Pro 2023 and 2026
  // warn at 150 MB RSS and force-stop around 160), so most of what that limit counts is invisible to V8 — RSS is the only number that would show it, and giving up on the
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
      assert.match(memorySuffix(), / — memory: rss \d+ MB, (container [\d/]+ MB, )?heap \d+ MB, video \d+ MB/);
    } else {
      assert.ok(memoryUnavailable());
      assert.match(memorySuffix(), / — memory: (container [\d/]+ MB, )?heap \d+ MB, video \d+ MB/);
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

/** A host that answers only on the paths given, and throws for everything else. */
function host(files: Record<string, string>, rss?: () => number) {
  useMemorySources({
    rss: rss ?? (() => {
      throw Object.assign(new Error('ENOENT: no such file or directory, uv_resident_set_memory'), { code: 'ENOENT' });
    }),
    read: (path) => {
      const body = files[path];
      if (body === undefined) throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
      return body;
    },
  });
}

test('VmRSS is read when libuv and statm both fail — the measured Homey Pro 2026 case', () => {
  // Both of the first two answered nothing on that host, so every memory line logged came out with no
  // rss at all while the platform killed the app on a number nobody could see.
  try {
    host({ '/proc/self/status': 'Name:\tnode\nVmPeak:\t 900000 kB\nVmRSS:\t   81920 kB\nThreads:\t11\n' });
    assert.equal(memory().rssMb, 80);
    assert.equal(memoryUnavailable(), false);
  } finally {
    useMemorySources();
  }
});

test('a host that answers on none of the three says so, once', () => {
  let reads = 0;
  try {
    useMemorySources({
      rss: () => {
        throw new Error('nope');
      },
      read: (path) => {
        reads++;
        throw new Error(`ENOENT: ${path}`);
      },
    });
    for (let i = 0; i < 5; i++) assert.equal(memory().rssMb, undefined);
    assert.ok(memoryUnavailable());
    // One probe each for statm, status and the two cgroup layouts — then never again.
    assert.ok(reads <= 4, `probed ${reads} times; the answer does not change`);
  } finally {
    useMemorySources();
  }
});

test('the cgroup reading is what the platform limit is enforced against, with its limit beside it', () => {
  // "Memory Warning Limit Reached" is a cgroup verdict, and it counts what RSS does not.
  try {
    host({ '/sys/fs/cgroup/memory.current': '89128960\n', '/sys/fs/cgroup/memory.max': '125829120\n' });
    const reading = memory();
    assert.equal(reading.containerMb, 85);
    assert.equal(reading.limitMb, 120);
    assert.match(memorySuffix(), / — memory: container 85\/120 MB, heap/, 'RSS is unreadable on this host, so the proxy leads');
  } finally {
    useMemorySources();
  }
});

test('cgroup v1 is read too, and its no-limit sentinel is not reported as headroom', () => {
  // v1 states "unlimited" as a page-aligned near-2^63, which would format as millions of MB and read
  // as though the app had terabytes to spare.
  try {
    host({
      '/sys/fs/cgroup/memory/memory.usage_in_bytes': '89128960\n',
      '/sys/fs/cgroup/memory/memory.limit_in_bytes': '9223372036854771712\n',
    });
    const reading = memory();
    assert.equal(reading.containerMb, 85);
    assert.equal(reading.limitMb, undefined, 'an unlimited cgroup states no limit, not a huge one');
    assert.match(memorySuffix(), /container 85 MB/);
  } finally {
    useMemorySources();
  }
});

test('cgroup v2 with no limit set reports the usage alone', () => {
  try {
    host({ '/sys/fs/cgroup/memory.current': '89128960\n', '/sys/fs/cgroup/memory.max': 'max\n' });
    assert.equal(memory().containerMb, 85);
    assert.equal(memory().limitMb, undefined);
  } finally {
    useMemorySources();
  }
});


const reading = (total: number) => ({ heapMb: total, externalMb: 0 });

test('the trail prints a new high, then one reading per period, never two back to back', () => {
  const trail = new MemoryTrail(8, 1_800_000);
  assert.deepEqual(trail.note(reading(30), 0), { text: 'memory high-water 30 MB — memory: heap 30 MB, video 0 MB', high: true });
  assert.equal(trail.note(reading(37), 60_000), undefined);
  assert.deepEqual(trail.note(reading(38), 120_000), { text: 'memory high-water 38 MB — memory: heap 38 MB, video 0 MB', high: true });
  assert.equal(trail.note(reading(38), 120_000 + 1_799_999), undefined);
  assert.deepEqual(trail.note(reading(33), 120_000 + 1_800_000), { text: 'memory 33 MB — memory: heap 33 MB, video 0 MB', high: false });
  assert.equal(trail.note(reading(33), 120_000 + 1_800_001), undefined);
});

test('the trail follows RSS, then the container charge, before the V8 pair', () => {
  assert.equal(trackedMb({ rssMb: 120, containerMb: 140, heapMb: 30, externalMb: 5 }), 120);
  assert.equal(trackedMb({ containerMb: 140, heapMb: 30, externalMb: 5 }), 140);
  assert.equal(trackedMb({ heapMb: 30, externalMb: 5 }), 35);
});

test('a collection is due once the V8 pair has climbed a step, and not again until it climbs from where that left it', () => {
  const reclaim = new Reclaim(4, 15_000);
  const at = (heapMb: number, externalMb: number) => ({ heapMb, externalMb });

  assert.equal(reclaim.due(at(34, 4), 0), false, 'the first reading is the floor');
  assert.equal(reclaim.due(at(36, 5), 5_000), false, '+3 is under the step');
  assert.equal(reclaim.due(at(36, 6), 10_000), true, '+4, heap and off-heap together');

  // Live memory: the collection freed nothing, so the floor moves up to it and it is not collected against again.
  reclaim.collected(at(36, 6), 10_000);
  assert.equal(reclaim.due(at(37, 6), 60_000), false);

  // Past the step again, but inside the gap: a full collection stops the event loop, so it waits.
  assert.equal(reclaim.due(at(40, 8), 20_000), false);
  assert.equal(reclaim.due(at(40, 8), 25_000), true);
});

test('RSS is not what a collection is judged on — only what V8 can free', () => {
  const reclaim = new Reclaim(4, 0);
  reclaim.due({ rssMb: 120, heapMb: 30, externalMb: 4 }, 0);
  assert.equal(reclaim.due({ rssMb: 149, heapMb: 30, externalMb: 4 }, 1), false);
});

test('the collector this runtime hands over frees a dropped Buffer, and leaves no global gc behind', () => {
  const collect = collector();
  assert.ok(collect, 'Node hands one over');
  assert.equal((globalThis as { gc?: unknown }).gc, undefined);

  collect();
  let held: Buffer | undefined = Buffer.alloc(40 * 1024 * 1024);
  const charged = memory().externalMb;
  assert.equal(held.length, 40 * 1024 * 1024);
  held = undefined;
  collect();
  const released = charged - memory().externalMb;
  assert.ok(released >= 35, `expected ~40 MB released, saw ${released}`);
});

test('a reading carries the heap V8 holds, and the line prints it', () => {
  const reading = memory();
  assert.ok(reading.heldMb !== undefined && reading.heldMb >= reading.heapMb);
  assert.match(memorySuffix({ heapMb: 14, externalMb: 2, heldMb: 47 }), /heap 14 MB, video 2 MB, held 47 MB$/);
  // Peak RSS needs no /proc, so it is there on a host that reports no RSS, and it is what the trail follows.
  assert.ok(reading.peakMb !== undefined && reading.peakMb >= reading.heldMb);
  assert.match(memorySuffix({ heapMb: 14, externalMb: 2, heldMb: 47, peakMb: 148 }), /held 47 MB, peak rss 148 MB$/);
  assert.equal(trackedMb({ heapMb: 14, externalMb: 2, peakMb: 148 }), 148);
});

test('sampleHeap names the function whose allocation is still alive', async () => {
  const kept: string[][] = [];
  function hoard(): void {
    for (let i = 0; i < 20_000; i += 1) kept.push(['a'.repeat(10) + i, 'b'.repeat(10) + i]);
  }
  const lines = await new Promise<string[]>((resolve) => {
    void sampleHeap(50, resolve).then((started) => {
      assert.equal(started, true);
      hoard();
    });
  });
  assert.ok(kept.length === 20_000);
  assert.match(lines[0]!, /MB sampled and still alive/);
  assert.ok(lines.some((line) => /hoard .*memory\.test\.ts:\d+$/.test(line)), lines.join('\n'));
});
