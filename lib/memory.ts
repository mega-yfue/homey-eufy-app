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
import { getHeapStatistics } from 'node:v8';

/** A reading, and where it came from — these are not the same measurement. */
export interface Memory {
  /** Resident set size in MB, where the platform reports it. The whole process. */
  rssMb?: number;
  /** V8 heap in use, in MB. Always available. */
  heapMb: number;
  /** Off-heap bytes V8 knows about, in MB — Buffers, so video. Always available. */
  externalMb: number;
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
    // `external_memory` is absent on older V8; 0 is honest there — it is "not reported", and this
    // number is only ever read as a trend.
    externalMb: mb(heap.external_memory ?? 0),
    ...cgroupReading(),
  };

  const rss = residentBytes();
  if (rss !== undefined) reading.rssMb = mb(rss);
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
  const { rssMb: rss, heapMb, externalMb, containerMb, limitMb } = reading;
  const parts: string[] = [];
  if (rss !== undefined) parts.push(`rss ${rss} MB`);
  if (containerMb !== undefined) {
    parts.push(limitMb !== undefined ? `container ${containerMb}/${limitMb} MB` : `container ${containerMb} MB`);
  }
  parts.push(`heap ${heapMb} MB`, `video ${externalMb} MB`);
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
  reservedMb = 0;
}

/** MB promised to work that is in flight and not yet visible in any reading. See {@link reserve}. */
let reservedMb = 0;

/**
 * Claim `mb` for work about to start, so a second caller asking {@link headroomFor} is told the truth.
 *
 * Without this the gate is blind to concurrency: a snapshot's cost appears in a reading only once it
 * has been paid, so two devices asked to snapshot in the same tick both see the same free memory, both
 * pass, and both spend. Four cameras on one dashboard makes that the normal case rather than the rare
 * one — and the peak is per capture, so four of them is four times the peak.
 *
 * The returned release is idempotent, and must be called on every exit path including the failing ones:
 * a reservation never given back is memory this app believes it has spent forever.
 */
export function reserve(mb: number): () => void {
  reservedMb += mb;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    reservedMb -= mb;
  };
}

/**
 * What an operation costing `needMb` may do here — and, in words, why.
 *
 * **This gate fails CLOSED, on purpose.** The costs it guards are permanent: opening a live P2P stream
 * takes a ~24 MB glibc arena block that is never returned, whether or not anything is decoded
 * (`docs/investigations/malloc-arenas.md`), and the H.265 decoder adds a floor step on top. An
 * operation that cannot be shown to fit is one that permanently moves an app closer to being killed, so
 * "no reading" and "no room" get the same answer.
 *
 * The four cases:
 *
 * - **A limit is stated and there is room** — allowed, and the reason says the numbers.
 * - **A limit is stated and there is not** — refused.
 * - **The cgroup is readable and states NO limit** — allowed. Nothing here enforces a per-app ceiling,
 *   which is the ordinary server case.
 * - **Nothing readable** — refused, because room cannot be demonstrated. This is the measured Homey Pro
 *   2026, where libuv, `/proc/self/statm` and `/proc/self/status` all failed.
 *
 * **It is necessary, not sufficient.** Athom's watchdog reads `mem.rss` in userspace and stops an app
 * at 150 MB; that is not a cgroup limit and does not have to appear here at all. A host whose cgroup
 * reports the machine's memory rather than the app's would look roomy and would still be killed. So a
 * `true` here means "no limit this app can see forbids it", never "this is safe" — which is why the
 * caller logs what it decided and on what numbers.
 *
 * Concurrency is accounted for through {@link reserve}: a caller that passes this gate and then starts
 * the work should hold a reservation for it, or the next caller in the same tick is told about memory
 * that is already spoken for.
 */
export function headroomFor(needMb: number, reading: Memory = memory()): { ok: boolean; why: string } {
  const { limitMb, containerMb, rssMb, heapMb, externalMb } = reading;
  if (limitMb === undefined) {
    // Distinguish "asked and there is no limit" from "could not ask". `containerMb` is only ever set by
    // a cgroup that answered, so its presence is what separates them.
    return containerMb !== undefined
      ? { ok: true, why: 'no per-app memory limit is stated here' }
      : { ok: false, why: 'this platform reports no memory limit and no usage, so headroom cannot be shown' };
  }
  const used = rssMb ?? containerMb ?? heapMb + externalMb;
  // Work already promised is subtracted as though it were spent: it is about to be, and a reading taken
  // before it lands would otherwise offer the same memory to two callers.
  const free = limitMb - used - reservedMb;
  const promised = reservedMb > 0 ? `, ${reservedMb} MB already promised to work in flight` : '';
  const why = `${free} MB free of ${limitMb} MB${promised}, and ${needMb} MB is needed`;
  return free >= needMb ? { ok: true, why } : { ok: false, why };
}
