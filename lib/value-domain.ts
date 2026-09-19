/**
 * Narrowing a value card's options to the ones ONE device accepts.
 *
 * Here rather than on the device because it is all judgement and no I/O, the same split `lib/scenes.ts`
 * makes: `EufyDeviceBase.valueChoices` reads what the unit says it accepts off the bound capability and
 * hands it straight to {@link valueChoices}.
 *
 * The case is a robot's suction. The scale a RoboVac reports is global — `2` is Turbo on every one of
 * them — so the capability and its condition and trigger cards carry all six levels. WHICH of them a
 * given robot can be SET to is a per-SKU fact the SDK reads off the model's own data-point catalog, and
 * an X10 Omni's menu is four levels, not six. A set-action card offering the other two offers a write
 * the robot will not honour, on a fire-and-forget wire where that looks like success.
 */

/** One option of a value card's named domain: the id the capability holds, and what a person reads. */
export interface ValueOption {
  id: string;
  label: string;
}

/** One row of a Homey autocomplete — the same shape a cleaning scene's row takes. */
export interface ValueChoice {
  id: string;
  name: string;
}

/**
 * The ids a device said it accepts, or `undefined` where it named none.
 *
 * `undefined` and an EMPTY list are the same answer and both mean "no opinion": the SDK publishes the
 * range only when the model's data-point catalog carries one, and a robot whose catalog is absent or
 * silent about the data point is not a robot that accepts nothing. Anything but a list of scalars is
 * read the same way, so a shape this app did not expect widens the card rather than emptying it.
 */
export function acceptedIds(supported: unknown): Set<string> | undefined {
  if (!Array.isArray(supported) || !supported.length) return undefined;
  const ids = supported.filter((v) => typeof v === 'number' || typeof v === 'string').map(String);
  return ids.length ? new Set(ids) : undefined;
}

/** Whether a device accepts a value — true where it has named no set at all. See {@link acceptedIds}. */
export function accepts(supported: unknown, value: unknown): boolean {
  const ids = acceptedIds(supported);
  return !ids || ids.has(String(value));
}

/**
 * The options this device offers for a value, filtered by what the user has typed.
 *
 * A device that named no set is offered its whole domain, which is what the dropdown these replaced
 * showed — so nothing is lost on a robot whose catalog this app cannot read.
 *
 * `label` renders one option, so the caller can localise it: the domain reaching here carries the
 * generator's English, while the capability's own definition in the manifest carries every language
 * the app ships.
 */
export function valueChoices(
  domain: readonly ValueOption[],
  supported: unknown,
  query: string,
  label: (option: ValueOption) => string = (option) => option.label,
): ValueChoice[] {
  const ids = acceptedIds(supported);
  const q = query.trim().toLowerCase();
  return domain
    .filter((option) => !ids || ids.has(option.id))
    .map((option) => ({ id: option.id, name: label(option) }))
    .filter((row) => !q || row.name.toLowerCase().includes(q));
}

/**
 * The options a device's own PICKER should carry, or `undefined` to leave the manifest's domain alone.
 *
 * The same narrowing the card gets, applied to the capability itself — so the tile offers an X10 Omni
 * the four levels it has rather than six with two that do nothing. Two answers mean "leave it":
 *
 *   - the device named no range ({@link acceptedIds}), so there is nothing to narrow to;
 *   - the narrowing keeps everything, so installing it would be a round trip that changes nothing.
 *
 * `keep` is the safety rail, and it is why this takes the values rather than only the ids. A capability
 * REJECTS a value outside its installed domain, and the scale is what a robot may report whatever its
 * menu offers — a robot boosting on carpet reports BoostIQ while its catalog names four levels. So the
 * values this device has actually shown stay in the domain, and the readout cannot be narrowed out of
 * existence.
 */
export function narrowedOptions<T extends { id?: string }>(
  domain: readonly T[],
  supported: unknown,
  keep: ReadonlySet<string>,
): readonly T[] | undefined {
  const ids = acceptedIds(supported);
  if (!ids || !domain.length) return undefined;
  const kept = domain.filter((option) => option.id !== undefined && (ids.has(option.id) || keep.has(option.id)));
  return kept.length && kept.length < domain.length ? kept : undefined;
}

/**
 * The value a card's argument stands for, whichever control carried it.
 *
 * An autocomplete hands the run listener the WHOLE chosen row (`{ id, name }`) while a dropdown hands
 * back the id itself — and a Flow built before a card's argument became an autocomplete still holds the
 * bare id. Both are the same answer here, so an existing Flow keeps running.
 */
export function chosenValue(raw: unknown): unknown {
  return raw && typeof raw === 'object' ? (raw as { id?: unknown }).id : raw;
}
