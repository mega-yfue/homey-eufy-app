/**
 * What this process is using, on a platform that will not tell you the usual way.
 *
 * `process.memoryUsage()` is not universally available: on Homey it throws
 * `ENOENT: uv_resident_set_memory`, because libuv reads RSS out of the process's own `/proc` entry
 * and the app container does not expose one. An unguarded call there is not a missing number, it is
 * an exception on whatever path happened to ask — which took a media session down mid-open and then
 * killed the app from a timer.
 *
 * The first version of this answered `undefined` there and moved on. That left the one platform with
 * a memory limit as the one platform with no memory reporting, which is exactly backwards: every
 * `opened`/`closed` line came out bare on the host where the numbers mattered, and an out-of-memory
 * crash had nothing in the log before it.
 *
 * `v8.getHeapStatistics()` needs no `/proc` — it asks V8, in-process — and it carries
 * **`external_memory`**, which is where Buffers live. That is the number this app actually needs: a
 * video fragment is a Buffer, so the thing most likely to grow is invisible in `used_heap_size` and
 * fully visible here. Measured: allocating a 50 MB Buffer moves `external_memory` by 50 MB and the
 * heap by nothing.
 */

import { readFileSync } from 'node:fs';
import { getHeapStatistics, setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

/** A reading, and where it came from — these are not the same measurement. */
export interface Memory {
  /** Resident set size in MB, where the platform reports it. The whole process. */
  rssMb?: number;
  /** V8 heap in use, in MB. Always available. */
  heapMb: number;
  /** Off-heap bytes V8 knows about, in MB — Buffers, so video. Always available. */
  externalMb: number;
  /**
   * The highest RSS this process has had, in MB, from `getrusage` — which needs no `/proc`. Minus
   * `heldMb` it is roughly what lives outside V8: the Node binary and what the allocator keeps.
   *
   * shortcut: a peak, and it can start at the size of the process that spawned this one, upgrade to a
   * live figure if a host ever exposes one.
   */
  peakMb?: number;
  /** Heap V8 HOLDS, in MB — at or above `heapMb`; the gap is resident memory a collection did not return. */
  heldMb?: number;
  /**
   * What the cgroup charges this app, in MB — a PROXY for RSS, not the watchdog's own number.
   *
   * Athom have confirmed the watchdog kills on `mem.rss` (visible from outside with
   * `homey api apps get-app-usage --id <app> --json`), and that an app cannot easily reach it from
   * inside its own process. This is what is left when that is true: measured on a Homey Pro 2026, libuv
   * AND `/proc/self/statm` both failed and every line the app logged came out with no `rss` at all.
   *
   * Read it as an upper bound rather than as the verdict. A cgroup counts page cache and kernel memory
   * that RSS does not, so it sits at or above the number the watchdog is reading — which is the safe
   * direction to be wrong in for a warning, and the wrong direction for a precise one.
   */
  containerMb?: number;
  /** The cgroup's own limit in MB, where it states one — so a reading can be read as a fraction of it. */
  limitMb?: number;
}

/** Which way RSS can be read here — settled on first use, so no path throws on every reading. */
let rssSource: 'uv' | 'statm' | 'status' | 'none' | undefined;

/**
 * Where the cgroup accounting lives on this host — v2, v1, or nowhere. Settled on first use.
 *
 * Two layouts and no way to know which without looking: cgroup v2 puts a plain byte count in
 * `memory.current` beside a `memory.max` that reads `max` when unlimited; v1 uses
 * `memory/memory.usage_in_bytes` and states an absurd sentinel rather than a word for "no limit".
 */
let cgroupSource: { usage: string; limit: string } | 'none' | undefined;

const CGROUPS: readonly { usage: string; limit: string }[] = [
  { usage: '/sys/fs/cgroup/memory.current', limit: '/sys/fs/cgroup/memory.max' },
  { usage: '/sys/fs/cgroup/memory/memory.usage_in_bytes', limit: '/sys/fs/cgroup/memory/memory.limit_in_bytes' },
];

/**
 * A limit past this is the kernel's way of saying "none", not a number to report.
 *
 * cgroup v1 states no-limit as a page-aligned near-`2^63`, which formats as millions of MB and would
 * make a log line read as though the app had terabytes of headroom.
 */
const NO_LIMIT_ABOVE = 2 ** 53;

/**
 * How this module reaches the platform. Swappable, because the paths that matter only exist on Homey.
 *
 * Everything interesting here — the `/proc/self/status` fallback, the cgroup layouts, the v1 no-limit
 * sentinel — runs on exactly one host and never in CI, which is how it stayed unverified in the first
 * place. One seam makes each of those a test that can fail.
 */
export interface MemorySources {
  /** `process.memoryUsage().rss`, which throws on a Homey rather than answering. */
  rss(): number;
  /** File contents, or a throw. */
  read(path: string): string;
}

const PLATFORM: MemorySources = {
  rss: () => process.memoryUsage().rss,
  read: (path) => readFileSync(path, 'utf8'),
};

let sources: MemorySources = PLATFORM;

/** Point the readings at something else. Tests only — pass nothing to restore the platform. */
export function useMemorySources(replacement?: Partial<MemorySources>): void {
  sources = { ...PLATFORM, ...replacement };
  resetMemoryProbe();
}

/** Read a file of one number, or `undefined` if it is missing, empty or not a number. */
function readNumberFile(path: string): number | undefined {
  try {
    const value = Number(sources.read(path).trim());
    return Number.isFinite(value) && value >= 0 ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Resident bytes out of `/proc/self/status`, whose `VmRSS` is stated in kB. */
function rssFromStatus(): number | undefined {
  try {
    const line = /^VmRSS:\s+(\d+)\s+kB$/m.exec(sources.read('/proc/self/status'));
    return line ? Number(line[1]) * 1024 : undefined;
  } catch {
    return undefined;
  }
}

/** Resident bytes out of `/proc/self/statm`, whose second field is resident pages. */
function rssFromStatm(): number | undefined {
  try {
    const pages = Number(sources.read('/proc/self/statm').split(' ')[1]);
    return Number.isFinite(pages) && pages > 0 ? pages * 4096 : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What the cgroup charges this app, and what it caps it at.
 *
 * Probed once and then read from the settled paths. A host with neither layout is answered `'none'`
 * and never probed again.
 */
function cgroupReading(): { containerMb?: number; limitMb?: number } {
  if (cgroupSource === 'none') return {};
  if (cgroupSource === undefined) {
    cgroupSource = CGROUPS.find((c) => readNumberFile(c.usage) !== undefined) ?? 'none';
    if (cgroupSource === 'none') return {};
  }
  const usage = readNumberFile(cgroupSource.usage);
  if (usage === undefined) return {};
  const limit = readNumberFile(cgroupSource.limit);
  return {
    containerMb: mb(usage),
    ...(limit !== undefined && limit < NO_LIMIT_ABOVE ? { limitMb: mb(limit) } : {}),
  };
}

const mb = (bytes: number): number => Math.round(bytes / 1024 / 1024);

/** What this process is using. Never throws. */
export function memory(): Memory {
  const heap = getHeapStatistics();
  const reading: Memory = {
    heapMb: mb(heap.used_heap_size),
    heldMb: mb(heap.total_heap_size),
    // `external_memory` is absent on older V8; 0 is honest there — it is "not reported", and this
    // number is only ever read as a trend.
    externalMb: mb(heap.external_memory ?? 0),
    ...cgroupReading(),
  };

  const rss = residentBytes();
  if (rss !== undefined) reading.rssMb = mb(rss);
  try {
    reading.peakMb = Math.round(process.resourceUsage().maxRSS / 1024); // kB on Linux
  } catch {
    // not reported here; the line goes without it
  }
  return reading;
}

/**
 * Resident bytes, from whichever of three sources this host answers on.
 *
 * libuv first, because it is the cheap one and it works everywhere else. `/proc/self/statm` next: the
 * same fact from the same kernel, read as a file, for a container whose libuv path is missing.
 * `/proc/self/status` last — a different file with a different reader, added because a Homey Pro 2026
 * was measured answering NEITHER of the first two, and every memory line it logged came out with no
 * `rss` at all while the platform killed the app on a number nobody could see.
 *
 * The winning source is remembered, so a host that answers on none is not made to fail three reads
 * every thirty seconds for the life of the process.
 */
function residentBytes(): number | undefined {
  if (rssSource === 'none') return undefined;

  if (rssSource === undefined || rssSource === 'uv') {
    try {
      const rss = sources.rss();
      rssSource = 'uv';
      return rss;
    } catch {
      // It worked before and stopped: treat as gone rather than probing every reading. A first-use
      // failure falls through to the file readers instead.
      if (rssSource === 'uv') {
        rssSource = 'none';
        return undefined;
      }
    }
  }

  if (rssSource === undefined || rssSource === 'statm') {
    const fromStatm = rssFromStatm();
    if (fromStatm !== undefined) {
      rssSource = 'statm';
      return fromStatm;
    }
    if (rssSource === 'statm') {
      rssSource = 'none';
      return undefined;
    }
  }

  const fromStatus = rssFromStatus();
  if (fromStatus !== undefined) {
    rssSource = 'status';
    return fromStatus;
  }
  rssSource = 'none';
  return undefined;
}

/** Resident set size in MB, or `undefined` where the platform does not report it. */
export function rssMb(): number | undefined {
  return memory().rssMb;
}

/**
 * `" — memory: rss 78 MB, container 82/120 MB, heap 21 MB, video 48 MB"`, for the end of a log line.
 *
 * Ordered by how close each number is to the one that ends the process, and that is RSS: Athom have
 * confirmed the watchdog kills on `mem.rss`. The container reading follows it as the stand-in for hosts
 * where RSS cannot be read from inside at all, carrying its limit so a line is a fraction rather than a
 * bare number. Video leads the V8 pair because that is the one that moves: a decoded frame is a Buffer,
 * and a capture that failed to release one shows up there and nowhere else.
 */
export function memorySuffix(reading: Memory = memory()): string {
  const { rssMb: rss, heapMb, externalMb, heldMb, peakMb, containerMb, limitMb } = reading;
  const parts: string[] = [];
  if (rss !== undefined) parts.push(`rss ${rss} MB`);
  if (containerMb !== undefined) {
    parts.push(limitMb !== undefined ? `container ${containerMb}/${limitMb} MB` : `container ${containerMb} MB`);
  }
  parts.push(`heap ${heapMb} MB`, `video ${externalMb} MB`);
  if (heldMb !== undefined) parts.push(`held ${heldMb} MB`);
  if (peakMb !== undefined) parts.push(`peak rss ${peakMb} MB`);
  return ` — memory: ${parts.join(', ')}`;
}

/** Whether the platform has told us it cannot report RSS. Only meaningful after a call. */
export function memoryUnavailable(): boolean {
  return rssSource === 'none';
}

/** Reset the cached answers. Tests only. */
export function resetMemoryProbe(): void {
  rssSource = undefined;
  cgroupSource = undefined;
}

/** The figure a {@link MemoryTrail} tracks: RSS, else the cgroup charge, else peak RSS, else heap plus off-heap. */
export function trackedMb(reading: Memory): number {
  return reading.rssMb ?? reading.containerMb ?? reading.peakMb ?? reading.heapMb + reading.externalMb;
}

/** One line a {@link MemoryTrail} decided a reading earns. */
export interface MemoryLine {
  text: string;
  /** True for a new high-water mark, false for the periodic reading. */
  high: boolean;
}

/**
 * Which memory readings are worth a log line: a new high-water mark, `stepMb` past the last one, or
 * otherwise one reading every `everyMs`.
 *
 * The high-water marks alone are printed during start-up and then fall out of the bounded log tail a
 * diagnostic report carries, so a report filed hours later holds no reading at all. The periodic line
 * keeps one in every tail. A high-water line resets the period, so the two never print back to back.
 */
export class MemoryTrail {
  private highWater = 0;
  private lastLineAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly stepMb: number,
    private readonly everyMs: number,
  ) {}

  /** The line `reading`, taken at `now` (ms), earns; `undefined` when it earns none. */
  note(reading: Memory, now: number): MemoryLine | undefined {
    const total = trackedMb(reading);
    if (total >= this.highWater + this.stepMb) {
      this.highWater = total;
      this.lastLineAt = now;
      return { text: `memory high-water ${total} MB${memorySuffix(reading)}`, high: true };
    }
    if (now - this.lastLineAt < this.everyMs) return undefined;
    this.lastLineAt = now;
    return { text: `memory ${total} MB${memorySuffix(reading)}`, high: false };
  }
}

/**
 * V8's own full collection, or `undefined` on a runtime that will not hand one over.
 *
 * Node exposes `gc` only under `--expose-gc`, and an app does not choose its host's flags. The flag
 * can be set on a running isolate, though, and a context created while it is set carries the
 * function; it is switched off again at once, so nothing else in the process sees a global `gc`.
 */
export function collector(): (() => void) | undefined {
  try {
    setFlagsFromString('--expose-gc');
    const gc: unknown = runInNewContext('gc');
    setFlagsFromString('--no-expose-gc');
    return typeof gc === 'function' ? () => void (gc as () => void)() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Stop V8 growing its young generation, which it doubles under a burst (to 32 MB) and never returns.
 *
 * Measured off-device: a sign-in-sized burst of JSON parsing peaked 40 MB lower with this set, and
 * ran about 65% slower. `--max-semi-space-size` is ignored on a running isolate; this one is not.
 * shortcut: freezes the young generation at whatever size it has when called, upgrade to a host
 * start-up flag (`--max-semi-space-size`) if Athom ever lets an app set one.
 */
export function capYoungGeneration(): boolean {
  try {
    setFlagsFromString('--semi-space-growth-factor=1');
    return true;
  } catch {
    return false;
  }
}

/**
 * When a full collection is worth forcing: once heap plus off-heap has climbed `stepMb` past where
 * the last collection left it, and never within `minGapMs` of the previous one.
 *
 * The host runs Node with a 64 MB old space, so V8 sees no pressure while the heap sits at half of
 * that, and a released Buffer keeps its off-heap bytes until a collection finds it. Both are resident
 * pages, counted against a 150 MB RSS limit that a quiet app already sits ~30 MB under. Diagnostic
 * reports from Homey Pros show the V8 pair 8–12 MB above its post-start figure in the last reading
 * before "Memory Warning Limit Reached", time after time.
 *
 * The floor follows what a collection leaves behind, so memory that is genuinely live raises it
 * and is not collected against again.
 */
export class Reclaim {
  private floor: number | undefined;
  private lastAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly stepMb: number,
    private readonly minGapMs: number,
  ) {}

  /** Whether `reading`, taken at `now` (ms), calls for a collection. The first reading only sets the floor. */
  due(reading: Memory, now: number): boolean {
    const total = reading.heapMb + reading.externalMb;
    if (this.floor === undefined) {
      this.floor = total;
      return false;
    }
    return total >= this.floor + this.stepMb && now - this.lastAt >= this.minGapMs;
  }

  /** Record a collection at `now` (ms) that left `reading` behind. */
  collected(reading: Memory, now: number): void {
    this.floor = reading.heapMb + reading.externalMb;
    this.lastAt = now;
  }
}

/** One call frame of a sampled heap profile, as V8's inspector reports it. */
interface HeapNode {
  callFrame: { functionName: string; url: string; lineNumber: number };
  selfSize: number;
  children: HeapNode[];
}

/**
 * Sample heap allocations for `ms`, then hand `report` the functions whose allocations are STILL alive.
 *
 * A heap snapshot would say the same and more, but it copies the heap, which this process cannot
 * afford. Sampling costs almost nothing and needs no debugger attached. Answers false where the
 * inspector is not available.
 */
export async function sampleHeap(ms: number, report: (lines: string[]) => void, top = 25): Promise<boolean> {
  try {
    const { Session } = await import('node:inspector');
    const session = new Session();
    session.connect();
    session.post('HeapProfiler.startSampling', { samplingInterval: 32_768 });
    setTimeout(() => {
      session.post('HeapProfiler.stopSampling', (err, result) => {
        session.disconnect();
        if (err) return report([`heap sampling failed: ${err.message}`]);
        const bytes = new Map<string, number>();
        const walk = (node: HeapNode): void => {
          const { functionName, url, lineNumber } = node.callFrame;
          const where = `${functionName || '(anonymous)'} ${url.split('/').slice(-2).join('/')}:${lineNumber + 1}`;
          if (node.selfSize > 0) bytes.set(where, (bytes.get(where) ?? 0) + node.selfSize);
          node.children.forEach(walk);
        };
        walk(result.profile.head as HeapNode);
        const sorted = [...bytes].sort((a, b) => b[1] - a[1]);
        const total = sorted.reduce((sum, [, size]) => sum + size, 0);
        report([
          `${(total / 1024 / 1024).toFixed(1)} MB sampled and still alive after ${ms / 1000} s, by allocating function:`,
          ...sorted.slice(0, top).map(([where, size]) => `${(size / 1024 / 1024).toFixed(2)} MB  ${where}`),
        ]);
      });
    }, ms).unref();
    return true;
  } catch {
    return false;
  }
}
