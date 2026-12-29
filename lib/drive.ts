/** What a HomeBase's storage report says: whether its drive needs somebody to look at it, and how full it is. */

import type { StationStorage } from '@mega-yfue/eufy-sdk';

/** Bay states that keep a fitted drive from recording: not partitioned, not eufy's, unformatted, another user's, bad. */
const UNUSABLE: ReadonlySet<number> = new Set([3, 4, 5, 6, 7]);

/** The first drive health that is a fault: 2 is critical, 3 bad. */
const CRITICAL = 2;

/** `undefined` with no drive in the bay, or no report of one: there is nothing to have a problem. */
export function driveProblem({ drive, driveStatus }: StationStorage): boolean | undefined {
  if (!driveStatus) return undefined;
  return UNUSABLE.has(driveStatus) || (drive?.health ?? 0) >= CRITICAL;
}

/**
 * Total, used and free in GB, as eufy's own storage screen shows them: the drive where one is fitted, else the
 * internal storage; free is the unused recording area and used is the rest. The screen divides a drive's sizes
 * by 1024 and the internal storage's by 1000.
 */
export function storageFigures({ drive, internal }: StationStorage): { total: number; used: number; free: number } | undefined {
  const inGB = (size: number, free: number, perGB: number) => ({ total: size / perGB, used: (size - free) / perGB, free: free / perGB });
  if (drive) return inGB(drive.sizeMiB, drive.videoSizeMiB - drive.videoUsedMiB, 1024);
  return internal && inGB(internal.sizeMB, internal.videoSizeMB - internal.videoUsedMB, 1000);
}
