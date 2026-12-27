/** Whether a HomeBase's drive needs somebody to look at it. */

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
