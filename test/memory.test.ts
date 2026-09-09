import { test } from 'vitest';
import assert from 'node:assert/strict';
import {
  headroomFor,
  memory,
  memorySuffix,
  memoryUnavailable,
  reserve,
  resetMemoryProbe,
  rssMb,
  useMemorySources,
} from '../lib/memory.js';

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

test('headroom is refused when the platform reports nothing — the measured Homey Pro case', () => {
  // The costs this gate guards are permanent: an arena block is never returned. So "cannot show room"
  // and "no room" have to answer the same, or the failure mode is an app that ratchets itself into a
  // forced stop on a host that could not tell it otherwise.
  try {
    useMemorySources({
      rss: () => {
        throw new Error('ENOENT: uv_resident_set_memory');
      },
      read: (path) => {
        throw new Error(`ENOENT: ${path}`);
      },
    });
    const budget = headroomFor(80);
    assert.equal(budget.ok, false);
    assert.match(budget.why, /headroom cannot be shown/);
  } finally {
    useMemorySources();
  }
});

test('headroom is allowed where a cgroup answers and states no limit', () => {
  // The ordinary server case: something is accounting, and nothing is capping.
  try {
    host({ '/sys/fs/cgroup/memory.current': '89128960\n', '/sys/fs/cgroup/memory.max': 'max\n' });
    const budget = headroomFor(80);
    assert.equal(budget.ok, true);
    assert.match(budget.why, /no per-app memory limit/);
  } finally {
    useMemorySources();
  }
});

test('a stated limit is measured against, both ways', () => {
  try {
    // 125 MB used of a 150 MB limit: 25 free, 80 needed.
    host(
      { '/sys/fs/cgroup/memory.current': `${125 * 1048576}\n`, '/sys/fs/cgroup/memory.max': `${150 * 1048576}\n` },
      () => 125 * 1048576,
    );
    const tight = headroomFor(80);
    assert.equal(tight.ok, false, 'a Homey Pro at its measured idle has nowhere near 80 MB spare');
    assert.match(tight.why, /25 MB free of 150 MB, and 80 MB is needed/);
  } finally {
    useMemorySources();
  }
  try {
    // The same limit on an app that has not grown into it.
    host(
      { '/sys/fs/cgroup/memory.current': `${40 * 1048576}\n`, '/sys/fs/cgroup/memory.max': `${150 * 1048576}\n` },
      () => 40 * 1048576,
    );
    assert.equal(headroomFor(80).ok, true);
  } finally {
    useMemorySources();
  }
});

test('RSS is what the headroom is measured from, since that is what the watchdog reads', () => {
  // A cgroup counts page cache and kernel memory too, so it sits above RSS. Measuring the gap from the
  // larger number would refuse captures a host has room for.
  try {
    host(
      { '/sys/fs/cgroup/memory.current': `${140 * 1048576}\n`, '/sys/fs/cgroup/memory.max': `${250 * 1048576}\n` },
      () => 60 * 1048576,
    );
    assert.match(headroomFor(80).why, /190 MB free/, 'measured from rss 60, not container 140');
  } finally {
    useMemorySources();
  }
});

test('work in flight is counted against the next caller, not offered to it twice', () => {
  try {
    // 60 MB used of 250: 190 free, which fits one 115 MB capture and not two. The figure is the
    // test's own, not SNAPSHOT_COST_MB — this is about the arithmetic, not about today's cost.
    host(
      { '/sys/fs/cgroup/memory.current': `${60 * 1048576}\n`, '/sys/fs/cgroup/memory.max': `${250 * 1048576}\n` },
      () => 60 * 1048576,
    );
    assert.equal(headroomFor(115).ok, true, 'one capture fits');

    const release = reserve(115);
    const second = headroomFor(115);
    assert.equal(second.ok, false, 'the second camera must not be offered the memory the first is spending');
    assert.match(second.why, /115 MB already promised to work in flight/);

    release();
    assert.equal(headroomFor(115).ok, true, 'and it comes back when the capture ends');
    release();
    assert.match(headroomFor(115).why, /190 MB free/, 'releasing twice must not credit the app twice');
  } finally {
    useMemorySources();
  }
});
