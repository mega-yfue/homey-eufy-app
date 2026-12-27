/**
 * The keypad passcodes this app added to a lock, as its device store keeps them, so a Flow card can offer
 * them by name to change or remove. The SDK cannot list a lock's codes, and the code itself is never kept.
 */

/** One added passcode: its password id, the name it was added under, and its user on the lock. */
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
