/**
 * Turning a doorbell's quick responses into rows a Flow autocomplete can offer.
 *
 * Here rather than on the device because this is all judgement and no I/O: the doorbell answers its
 * own list over P2P, and the only work left is deciding what to call each entry and which ones match
 * what the user typed. `EufyDeviceBase.quickResponseChoices` fetches the list and hands it straight to
 * {@link quickResponseChoices}.
 */

import type { QuickResponse } from '@mega-yfue/eufy-sdk';

/** One row of a Homey autocomplete: the voice id the SDK verb takes, and what the user reads. */
export interface QuickResponseChoice {
  id: number;
  name: string;
}

/** How many rows Homey is offered at once. Its list is bounded, and a long one is slow to read. */
const MAX_CHOICES = 50;

/**
 * What one response is called: the name the doorbell reports, else its id.
 *
 * The doorbell names both kinds — the vendor's shipped replies and the ones recorded in the eufy app —
 * so the fallback is for an entry that arrived without one.
 */
export function quickResponseLabel(response: QuickResponse): string {
  return response.name.trim() || `Response ${response.voiceId}`;
}

/**
 * The responses worth offering, filtered by what the user has typed.
 *
 * An entry whose voice id is not a number is left out: it is the value the doorbell plays by, and a
 * row that cannot carry one is a choice that can only fail. An absent list and an empty one are the
 * same answer — a doorbell that did not answer has nothing to offer, which is what the picker shows.
 */
export function quickResponseChoices(
  responses: readonly QuickResponse[] | undefined,
  query: string,
): QuickResponseChoice[] {
  const q = query.trim().toLowerCase();
  return (responses ?? [])
    .filter((response) => Number.isFinite(response.voiceId))
    .map((response) => ({ id: response.voiceId, name: quickResponseLabel(response) }))
    .filter((row) => !q || row.name.toLowerCase().includes(q) || String(row.id).includes(q))
    .slice(0, MAX_CHOICES);
}
