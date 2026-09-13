/**
 * Turning a robot's saved cleaning scenes into rows a Flow autocomplete can offer.
 *
 * Here rather than on the device because this is all judgement and no I/O: `scenes()` answers from a
 * report the SDK already holds, so the only real work is deciding which scenes a person should be able
 * to choose and what to call the ones the robot did not name. `EufyDeviceBase.sceneChoices` reads the
 * list off the bound capability and hands it straight to {@link sceneChoices}.
 */

import type { SceneType, VacuumScene } from '@mega-yfue/eufy-sdk';

/** One row of a Homey autocomplete: the id the SDK verb takes, and what the user reads. */
export interface SceneChoice {
  id: number;
  name: string;
  description?: string;
}

/**
 * What to call each of the vendor's built-in cleaning scenes.
 *
 * A scene the user made carries the name they gave it in the eufy app; the four the vendor ships carry
 * none at all and arrive identified only by `type`. Labelled here rather than in the SDK because these
 * are words for a picker — reporting the `type` it was sent is the SDK's job, and translating an enum
 * into something a person reads is this app's.
 *
 * `custom` is absent deliberately: a custom scene with no name is one the robot did not name and this
 * app cannot either, so it falls back to its id rather than being called "Custom" four times over.
 */
const BUILT_IN_SCENE_NAMES: Partial<Record<SceneType, string>> = {
  wholeHouseDaily: 'Whole house — daily',
  wholeHouseDeep: 'Whole house — deep',
  afterDinner: 'After dinner',
  petArea: 'Pet area',
};

/** How many rows Homey is offered at once. Its list is bounded, and a long one is slow to read. */
const MAX_CHOICES = 50;

/** What one scene is called: its own name, else the vendor's label for its type, else its id. */
export function sceneLabel(scene: VacuumScene): string {
  return scene.name?.trim() || BUILT_IN_SCENE_NAMES[scene.type] || `Scene ${scene.id}`;
}

/**
 * The scenes worth offering, filtered by what the user has typed.
 *
 * **Invalid scenes are left out.** A robot keeps a scene whose map was deleted and reports it unusable;
 * offering one would let a person build a Flow that the robot refuses every time it runs, and the
 * refusal would arrive as a failed Flow with no explanation attached to the scene that caused it.
 *
 * An absent list and an empty one are the same answer on purpose — a robot that has not reported its
 * scenes yet has nothing to offer, which is what the picker should show.
 */
export function sceneChoices(scenes: readonly VacuumScene[] | undefined, query: string): SceneChoice[] {
  const q = query.trim().toLowerCase();
  return (scenes ?? [])
    .filter((scene) => scene.valid)
    .map((scene) => ({ id: scene.id, name: sceneLabel(scene) }))
    .filter((row) => !q || row.name.toLowerCase().includes(q) || String(row.id).includes(q))
    .slice(0, MAX_CHOICES);
}
