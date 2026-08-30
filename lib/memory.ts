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

/** A reading, and where it came from — the two sources are not the same measurement. */
export interface Memory {
  /** Resident set size in MB, where the platform reports it. The whole process. */
  rssMb?: number;
  /** V8 heap in use, in MB. Always available. */
  heapMb: number;
  /** Off-heap bytes V8 knows about, in MB — Buffers, so video. Always available. */
  externalMb: number;
}

/** Which way RSS can be read here — settled on first use, so no path throws on every reading. */
let rssSource: 'uv' | 'statm' | 'none' | undefined;

const mb = (bytes: number): number => Math.round(bytes / 1024 / 1024);

/** What this process is using. Never throws. */
export function memory(): Memory {
  const heap = getHeapStatistics();
  const reading: Memory = {
    heapMb: mb(heap.used_heap_size),
    // `external_memory` is absent on older V8; 0 is honest there — it is "not reported", and this
    // number is only ever read as a trend.
    externalMb: mb(heap.external_memory ?? 0),
  };

  if (rssSource === 'none') return reading;

  if (rssSource === 'statm') {
    try {
      const pages = Number(readFileSync('/proc/self/statm', 'utf8').split(' ')[1]);
      if (Number.isFinite(pages) && pages > 0) reading.rssMb = mb(pages * 4096);
      return reading;
    } catch {
      rssSource = 'none';
      return reading;
    }
  }

  if (rssSource === undefined || rssSource === 'uv') {
    try {
      reading.rssMb = mb(process.memoryUsage().rss);
      rssSource = 'uv';
      return reading;
    } catch {
      if (rssSource === 'uv') {
        // It worked before and stopped — treat as gone rather than probing on every reading.
        rssSource = 'none';
        return reading;
      }
    }
  }

  // libuv's call failed, but that only proves ITS path is missing. The platform killed this app at a
  // measured heap+external of ~35 MB against a 120 MB limit, so most of what the limit counts is
  // invisible to V8 — and RSS is the only number that would show it. `/proc/self/statm` is the same
  // fact from the same kernel, read as a file: field 2 is resident pages.
  try {
    const pages = Number(readFileSync('/proc/self/statm', 'utf8').split(' ')[1]);
    if (Number.isFinite(pages) && pages > 0) {
      reading.rssMb = mb(pages * 4096);
      rssSource = 'statm';
      return reading;
    }
  } catch {
    /* genuinely unavailable */
  }
  rssSource = 'none';
  return reading;
}

/** Resident set size in MB, or `undefined` where the platform does not report it. */
export function rssMb(): number | undefined {
  return memory().rssMb;
}

/**
 * `" — memory: heap 21 MB, video 48 MB"`, for the end of a log line.
 *
 * Video before heap in prominence because that is the one that moves: three 1080p fragments per
 * camera are Buffers, and a stream that fails to release them shows up here and nowhere else.
 */
export function memorySuffix(): string {
  const { rssMb: rss, heapMb, externalMb } = memory();
  const parts = [`heap ${heapMb} MB`, `video ${externalMb} MB`];
  if (rss !== undefined) parts.unshift(`rss ${rss} MB`);
  return ` — memory: ${parts.join(', ')}`;
}

/** Whether the platform has told us it cannot report RSS. Only meaningful after a call. */
export function memoryUnavailable(): boolean {
  return rssSource === 'none';
}

/** Reset the cached answer. Tests only. */
export function resetMemoryProbe(): void {
  rssSource = undefined;
}
