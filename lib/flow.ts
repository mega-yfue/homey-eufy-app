/**
 * The Flow trigger surface.
 *
 * One device trigger per SDK semantic event, plus one generic "any detection" card carrying the
 * detection type as a token — the Reolink idea, and the thing that keeps a detection class the SDK
 * adds later usable in Flows without an app release.
 *
 * The event names come from the SDK's own capability modules, so this file supplies only what the SDK
 * cannot: the English a person reads on the card.
 */

/**
 * Homey Flow card id for a semantic event on one tile.
 *
 * The tile is part of the id because Homey requires Flow card ids to be unique across the WHOLE app,
 * not per driver — and most of these events are emitted by several tiles (a battery alert comes from
 * cameras, locks, keypads and sensors alike). Namespacing by tile is what lets each driver declare
 * only the cards its devices can fire.
 */
export function triggerIdFor(tile: string, event: string): string {
  return `eufy_${tile}_${event.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()}`;
}

/** The generic card every detection also fires, with the kind of detection as a token. */
export function anyDetectionIdFor(tile: string): string {
  return `eufy_${tile}_any_detection`;
}

/**
 * Titles for each semantic event, as a Flow card reads them: "When ...".
 *
 * Hand-written because it is copy, not protocol. An event with no entry here still gets a card — the
 * generator falls back to a humanised form of its name — but it reads worse, so a new SDK event
 * should gain a line.
 */
export const EVENT_TITLES: Readonly<Record<string, string>> = {
  motion: 'Motion was detected',
  personDetected: 'A person was detected',
  strangerDetected: 'An unrecognised person was detected',
  petDetection: 'A pet was detected',
  vehicleDetected: 'A vehicle was detected',
  dogDetected: 'A dog was detected',
  soundDetected: 'A sound was detected',
  cryingDetected: 'Crying was detected',
  doorbellPress: 'The doorbell was pressed',
  packageDelivered: 'A package was delivered',
  packageTaken: 'A package was taken',
  packageStranded: 'A package is still waiting',
  contactState: 'The contact opened or closed',
  lockState: 'The lock changed',
  armingModeChanged: 'The guard mode changed',
  alarm: 'The alarm went off',
  batteryLevel: 'The battery level changed',
  batteryAlert: 'The battery is low',
  cameraEnabled: 'The camera was turned on or off',
};

/**
 * Which events count as a detection, and so also fire {@link ANY_DETECTION_TRIGGER}.
 *
 * State changes (a lock turning, a battery reading, guard mode) are deliberately excluded: "something
 * was detected" should mean the camera saw something, not that a number moved.
 */
export const DETECTION_EVENTS: readonly string[] = [
  'motion',
  'personDetected',
  'strangerDetected',
  'petDetection',
  'vehicleDetected',
  'dogDetected',
  'soundDetected',
  'cryingDetected',
  'doorbellPress',
  'packageDelivered',
  'packageTaken',
  'packageStranded',
];

/** Whether an event should also fire the generic detection card. */
export function isDetection(event: string): boolean {
  return DETECTION_EVENTS.includes(event);
}

/** `packageDelivered` → `Package delivered`, for an event with no hand-written title. */
export function humanise(event: string): string {
  const spaced = event.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

/** The card title for an event, preferring the hand-written one. */
export function titleFor(event: string): string {
  return EVENT_TITLES[event] ?? humanise(event);
}
