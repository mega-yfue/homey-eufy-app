/** A camera's saved pan-tilt positions as rows a Flow autocomplete can offer. */

import type { PtzPreset } from '@mega-yfue/eufy-sdk';

/** One row of a Homey autocomplete: the preset id the camera moves to, and what the user reads. */
export interface PresetChoice {
  id: number;
  name: string;
}

/**
 * The occupied slots, numbered by their place among all slots — the camera reports no names. `label` words
 * one number in the user's language.
 */
export function presetChoices(presets: readonly PtzPreset[] | undefined, query: string, label: (n: number) => string): PresetChoice[] {
  const q = query.trim().toLowerCase();
  return (presets ?? [])
    .map((preset, index) => ({ id: preset.id, name: label(index + 1), empty: preset.raw.enable === 0 }))
    .filter((row) => !row.empty && row.name.toLowerCase().includes(q))
    .map(({ id, name }) => ({ id, name }));
}
