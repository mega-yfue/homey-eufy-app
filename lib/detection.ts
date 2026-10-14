/**
 * Detections as STATE, not just as an edge.
 *
 * The SDK announces a detection as a push event — `petDetection` arrives when a pet is seen, and
 * nothing ever arrives to say the pet has gone. That is the whole story on the wire: eufy has no
 * "no pet now" signal, because a camera reports what it saw rather than what it currently sees.
 *
 * A Flow trigger is the natural shape for that and the app has had one per detection all along. What
 * it cannot do is answer a question later: a trigger fires and is over, so a Flow condition cannot ask
 * "was a vehicle seen in the last minute?", a dashboard has nothing to draw, and Insights has nothing
 * to chart. That is what the old app's row of binary sensors was for.
 *
 * So the state is synthesised: the event sets the capability true, and a timer clears it. The clear
 * time is a per-device setting because the right answer depends on the camera and on what the Flow is
 * for — a driveway watching for a vehicle wants longer than a doorbell watching for a face.
 *
 * The synthesis is honest as long as it is not mistaken for a reading: the capability means "this was
 * detected within the last N seconds", never "this is present now". Nothing here reads a param.
 */

/** One detection, and the capabilities its event lights up. */
export interface DetectionAlarm {
  /** The SDK semantic event name, as `DeviceEventMap` declares it. */
  event: string;
  /** Every capability the event sets true. */
  ids: readonly string[];
}

/**
 * The event → capability table.
 *
 * `motion` and `personDetected` both light Homey's own `alarm_motion`, because that is what a Homey
 * user, a dashboard and every other app mean by motion — and a person walking past is motion. Person
 * ALSO gets its own capability, since "someone was there" and "something moved" are different
 * questions and a Flow should be able to ask either.
 *
 * `doorbellPress` lights a capability of its own on the same terms: a press is an instant, and the
 * capability says the doorbell rang within the device's clear time — a row on the tile, and a state a
 * Flow condition or Insights can read, which the trigger card alone is not.
 */
export const DETECTION_ALARMS: readonly DetectionAlarm[] = [
  { event: 'motion', ids: ['alarm_motion'] },
  { event: 'personDetected', ids: ['alarm_motion', 'eufy_detect_person'] },
  { event: 'strangerDetected', ids: ['eufy_detect_stranger'] },
  { event: 'petDetection', ids: ['eufy_detect_pet'] },
  { event: 'vehicleDetected', ids: ['eufy_detect_vehicle'] },
  { event: 'soundDetected', ids: ['eufy_detect_sound'] },
  { event: 'cryingDetected', ids: ['eufy_detect_crying'] },
  { event: 'doorbellPress', ids: ['eufy_detect_ring'] },
  { event: 'packageDelivered', ids: ['eufy_detect_package_delivered'] },
  { event: 'packageTaken', ids: ['eufy_detect_package_taken'] },
  { event: 'packageStranded', ids: ['eufy_detect_package_stranded'] },
];

/**
 * Titles for the capabilities this app has to define itself.
 *
 * Homey has `alarm_motion` and nothing else that fits — no `alarm_pet`, no `alarm_vehicle` — so every
 * other detection is a generated boolean sensor. Past tense on purpose: the capability says something
 * WAS detected, which is the only thing the wire supports saying.
 */
export const DETECTION_CAPABILITIES: Readonly<Record<string, string>> = {
  eufy_detect_person: 'Person detected',
  eufy_detect_stranger: 'Stranger detected',
  eufy_detect_pet: 'Pet detected',
  eufy_detect_vehicle: 'Vehicle detected',
  eufy_detect_sound: 'Sound detected',
  eufy_detect_crying: 'Crying detected',
  eufy_detect_ring: 'Doorbell rang',
  eufy_detect_package_delivered: 'Package delivered',
  eufy_detect_package_taken: 'Package taken',
  eufy_detect_package_stranded: 'Package waiting',
};

/**
 * The detection an SDK event is PRESENTED as, where the vendor offers one control for two of them.
 *
 * eufy's own app has a single **Pet detection** switch, and a camera that has it reports a pet under
 * whichever id its family speaks: 3106 in the indoor and doorbell vocabularies, 3108-3110 in the
 * HB3-paired one — which the SDK names `dogDetected`, with a lick/poop discriminator, because that is
 * genuinely what the wire distinguishes. Keeping that split here would put two sensor rows and two
 * Flow cards behind one switch the user can see, which is a surface the vendor does not have.
 *
 * So the app folds the second into the first, and does it in ONE place: everything downstream —
 * the capability, the card, the card's filter, the generic card's token — asks this first, so a Flow
 * built on "a pet was detected" fires whichever id the camera happens to speak.
 *
 * The SDK is right to keep them apart; it carries what the wire says. This is the presentation of it.
 */
const PRESENTED_AS: Readonly<Record<string, string>> = { dogDetected: 'petDetection' };

/** The detection an event is shown as — itself, unless {@link PRESENTED_AS} folds it into another. */
export function presentedDetection(event: string): string {
  return PRESENTED_AS[event] ?? event;
}

const BY_EVENT = new Map(DETECTION_ALARMS.map((a) => [a.event, a]));

/** Every capability a detection can light, across all of them. */
export const DETECTION_ALARM_IDS: readonly string[] = [
  ...new Set(DETECTION_ALARMS.flatMap((a) => a.ids)),
];

/** The capabilities one event lights up, or none if it is not a detection. */
export function alarmIdsFor(event: string): readonly string[] {
  return BY_EVENT.get(presentedDetection(event))?.ids ?? [];
}

/**
 * The capability whose presence on a device proves it reports this detection.
 *
 * The MOST SPECIFIC capability the event lights, which is the last one listed: `personDetected`
 * lights Homey's shared `alarm_motion` as well as its own `eufy_detect_person`, and only the second
 * says anything about whether this unit does person detection at all. A device carrying it was given
 * it by the reconcile, off the events the SDK says the unit emits — so it is the one fact a
 * statically-declared Flow card can be narrowed by. See `detectionCardFilter` in lib/flow.ts.
 *
 * `undefined` for an event that lights nothing.
 */
export function detectionMarkerFor(event: string): string | undefined {
  return alarmIdsFor(event).at(-1);
}

/** Every capability a device emitting these events should carry. Order is stable for tests. */
export function alarmIdsForEvents(events: readonly string[]): string[] {
  const presented = new Set(events.map(presentedDetection));
  const ids: string[] = [];
  for (const alarm of DETECTION_ALARMS) {
    if (!presented.has(alarm.event)) continue;
    for (const id of alarm.ids) if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

/**
 * The detection capabilities a device should put down at startup: every one it carries that does not
 * already read `false`.
 *
 * Covers two states. A `true` survived a restart that killed the timer which would have cleared it.
 * A `null` is a capability Homey has never been given a value for, which is every detection added
 * before its first event — and since an event is the only thing that ever writes one, it would
 * otherwise stay valueless until something is detected. Both mean "nothing detected recently", the
 * one claim a just-connected device can make.
 */
export function detectionsToReset(has: (id: string) => boolean, value: (id: string) => unknown): string[] {
  return DETECTION_ALARM_IDS.filter((id) => has(id) && value(id) !== false);
}

/** How long a detection stays true when the device has not been told otherwise. */
export const DEFAULT_CLEAR_SECONDS = 30;

/**
 * Bounds on the per-device setting.
 *
 * Below a second the alarm would clear before a Flow could read it; above an hour it is not a
 * detection any more, it is a mode. Clamped rather than rejected — a setting out of range should
 * behave sensibly, not stop the device working.
 */
export const MIN_CLEAR_SECONDS = 1;
export const MAX_CLEAR_SECONDS = 3600;

/** Read a stored setting into a usable number of seconds. */
export function clearSecondsFrom(setting: unknown): number {
  const n = Number(setting);
  if (!Number.isFinite(n)) return DEFAULT_CLEAR_SECONDS;
  return Math.min(MAX_CLEAR_SECONDS, Math.max(MIN_CLEAR_SECONDS, Math.round(n)));
}

export interface AlarmLatchOptions {
  /** Write a capability. Rejections are the caller's to log. */
  set(id: string, value: boolean): Promise<void>;
  /** Whether this device actually carries the capability. Asked per trip, since they can widen. */
  has(id: string): boolean;
  /**
   * How long an alarm stays true, in seconds.
   *
   * Asked at TRIP time rather than held, so changing the setting applies to the next detection
   * instead of to the next restart.
   */
  clearSeconds(): number;
  error?(...args: unknown[]): void;
}

/**
 * Holds detection alarms true for a while.
 *
 * One per device. Re-tripping restarts the clock rather than adding a second timer, so a camera
 * announcing motion every two seconds stays true throughout and clears once, at the end.
 */
export class AlarmLatch {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(private readonly opts: AlarmLatchOptions) {}

  /** A detection arrived. No-op for an event that is not one, or a capability this device lacks. */
  trip(event: string): void {
    const ms = Math.round(this.opts.clearSeconds() * 1000);
    for (const id of alarmIdsFor(event)) {
      if (!this.opts.has(id)) continue;
      this.write(id, true);

      const running = this.timers.get(id);
      if (running) clearTimeout(running);
      const timer = setTimeout(() => {
        this.timers.delete(id);
        this.write(id, false);
      }, ms);
      timer.unref?.();
      this.timers.set(id, timer);
    }
  }

  /** Whether an alarm is currently held true. Tests, and a caller that wants to know. */
  get held(): readonly string[] {
    return [...this.timers.keys()];
  }

  /**
   * Drop every pending clear and put the alarms back down.
   *
   * Both halves matter on the way out: a timer left armed fires against a device that is gone, and an
   * alarm left true is a detection that never ends.
   */
  dispose(): void {
    for (const [id, timer] of this.timers) {
      clearTimeout(timer);
      this.write(id, false);
    }
    this.timers.clear();
  }

  private write(id: string, value: boolean): void {
    void this.opts.set(id, value).catch((err: unknown) => this.opts.error?.(`detection ${id}`, err));
  }
}
