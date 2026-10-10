/**
 * What happened recently, across every device — the record the activity widget reads.
 *
 * A Flow trigger fires and is over, and a latched detection capability says only that something was
 * seen within its clear time, so neither can answer "what happened in the last hour, in what order".
 * This holds the answer in memory, bounded, and nothing else: no device is asked anything to fill it,
 * and a dashboard reading it costs a copy of at most {@link DEFAULT_CAPACITY} small objects.
 *
 * In memory only, so an app restart starts it empty. That is stated on the widget rather than worked
 * around: persisting it would write to `/userdata` on every detection, and a camera on a busy street
 * detects a great deal.
 */

import { presentedDetection } from './detection.js';
import { isDetection } from './flow.js';
import { lockedFromEvent } from './lock.js';

/**
 * How many entries are kept.
 *
 * Fifty is more than the widget's largest setting shows, so the oldest visible row never falls off
 * while the widget is drawing; the list is small enough that its memory is noise beside one Buffer.
 */
export const DEFAULT_CAPACITY = 50;

/**
 * How close together two identical reports on one device count as the same occurrence.
 *
 * A camera watching someone walk up a drive reports motion every few seconds for as long as they are
 * in view. Fifty rows of one person on one camera would push every other device off the list, so a
 * repeat inside this window moves the existing row to the top and counts it instead.
 */
export const MERGE_WINDOW_MS = 60_000;

/** One row of the record. */
export interface ActivityEntry {
  /** The device's serial — the registry's key, so a reader can resolve its current name. */
  sn: string;
  /** The device's name when the entry was recorded, for a device that has since been removed. */
  name: string;
  /** The pairing tile the device lives in. */
  tile: string;
  /**
   * What happened: the detection the event is presented as (`motion`, `personDetected`, …), or one of
   * `locked`, `unlocked`, `alarm`, `opened`, `batteryLow`.
   */
  kind: string;
  /** When it last happened, in epoch milliseconds. */
  at: number;
  /** How many reports this row stands for — more than one when repeats were merged into it. */
  count: number;
}

/**
 * The activity kind one SDK event is recorded as, or `undefined` when it is not worth a row.
 *
 * Detections are recorded under the name they are presented as, so a pet reported under either of
 * its ids is one kind. The other events are recorded only for the transition a person would call
 * something happening: a bolt that moved, an alarm that fired rather than one counting down, a
 * contact that opened, a battery reported LOW rather than full. A lock event that carries no direction
 * and every `propertyChanged` are not activity.
 */
export function activityKind(eventName: string, event: unknown): string | undefined {
  if (isDetection(eventName)) return presentedDetection(eventName);
  const payload = (event ?? {}) as { eventType?: unknown; phase?: unknown; open?: unknown; state?: unknown };
  switch (eventName) {
    case 'lockState': {
      const locked = lockedFromEvent(payload.eventType);
      return locked === undefined ? undefined : locked ? 'locked' : 'unlocked';
    }
    case 'alarm':
      return payload.phase === 'triggered' ? 'alarm' : undefined;
    case 'contactState':
      return payload.open === true ? 'opened' : undefined;
    case 'batteryAlert':
      return payload.state === 'low' ? 'batteryLow' : undefined;
    default:
      return undefined;
  }
}

/** A bounded, newest-first record of {@link ActivityEntry} rows. */
export class ActivityLog {
  private readonly entries: ActivityEntry[] = [];
  private readonly capacity: number;
  private readonly now: () => number;

  constructor(options: { capacity?: number; now?: () => number } = {}) {
    this.capacity = options.capacity ?? DEFAULT_CAPACITY;
    this.now = options.now ?? Date.now;
  }

  /**
   * Record one occurrence.
   *
   * A repeat of the same kind on the same device within {@link MERGE_WINDOW_MS} of its last report is
   * merged into that row, which moves to the top with its count raised; anything else is a new row,
   * and the oldest row is dropped once the record is full.
   */
  record(entry: { sn: string; name: string; tile: string; kind: string }): void {
    const at = this.now();
    const index = this.entries.findIndex((e) => e.sn === entry.sn && e.kind === entry.kind);
    const previous = index >= 0 ? this.entries[index] : undefined;
    if (previous && at - previous.at <= MERGE_WINDOW_MS) {
      this.entries.splice(index, 1);
      this.entries.unshift({ ...previous, name: entry.name, at, count: previous.count + 1 });
      return;
    }
    this.entries.unshift({ ...entry, at, count: 1 });
    if (this.entries.length > this.capacity) this.entries.length = this.capacity;
  }

  /** The newest `limit` rows, newest first, as copies the caller may keep. */
  recent(limit = this.capacity): ActivityEntry[] {
    return this.entries.slice(0, Math.max(0, limit)).map((e) => ({ ...e }));
  }
}
