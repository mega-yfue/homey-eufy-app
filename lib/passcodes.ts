/**
 * The keypad passcodes a Flow card offers by name to change or remove: the ones the lock lists, and the ones
 * this app added, as its device store keeps them, for when the lock does not answer. The code itself is
 * never kept.
 */

/** One passcode: its password id, its name, and its user on the lock. */
export interface AddedPasscode {
  id: string;
  name: string;
  shortUserId: string;
}

/** How many are kept, newest first — one-time codes add up and nothing says when one was used. */
const MAX_KEPT = 50;

/** The list after an add or a removal succeeded; any other method leaves it as it is. */
export function passcodesAfter(kept: readonly AddedPasscode[], method: string, args: readonly unknown[], result: unknown): readonly AddedPasscode[] {
  if (method === 'deleteUser') return kept.filter((row) => row.shortUserId !== args[0]);
  if (method !== 'addPasscode') return kept;
  const { shortUserId, passwordId } = result as { shortUserId: string; passwordId: string };
  return [{ id: passwordId, name: String(args[0]), shortUserId }, ...kept].slice(0, MAX_KEPT);
}

/** The passcodes a lock listed, as the cards offer them; `undefined` when it listed none it could. */
export function listedPasscodes(listed: unknown): AddedPasscode[] | undefined {
  if (!Array.isArray(listed)) return undefined;
  return (listed as { passwordId: string; name: string; shortUserId: string }[]).map(({ passwordId, name, shortUserId }) => ({ id: passwordId, name, shortUserId }));
}
