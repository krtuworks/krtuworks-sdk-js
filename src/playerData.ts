/**
 * What the device keeps for a player. Every owner of such data is one entry of the list in `parts.ts` and says what it does when the
 * anonymous player becomes the first player (`anonymousStart`), when a merged account's data comes to the player it went into (`merge`)
 * and when the account is deleted (`delete`); a step it does not name does nothing. The player's lifecycle walks the list and names no owner.
 */
export interface PlayerData {
  anonymousStart?(subject: string): Promise<unknown>;
  merge?(from: string, to: string): Promise<unknown>;
  delete?(owner: string): Promise<unknown>;
}

/**
 * Runs `step` for every item, also when one fails; the first failure is thrown after the last item. What a deleted account leaves is tried key
 * by key: one key the store refuses must not leave the keys behind it.
 */
export async function eachOf<T>(items: Iterable<T> | PromiseLike<Iterable<T>>, step: (item: T) => Promise<unknown>): Promise<void> {
  let failure: { error: unknown } | null = null;
  for (const item of await items) {
    try {
      await step(item);
    } catch (error) {
      failure ??= { error };
    }
  }
  if (failure) throw failure.error;
}

/** Runs every step, also when one fails; the first failure is thrown after the last step. */
export async function allOf(steps: ReadonlyArray<() => Promise<unknown>>): Promise<void> {
  await eachOf(steps, (step) => step());
}

/** The owner name of what is made before any player plays. */
export const ANONYMOUS = 'anon';

/** A queue that moves between owners (`move`) and drops one (`drop`): it goes to the first player, to the account a merge went into, and with a deleted account. */
export function queueOwner(queue: { move(from: string, to: string): Promise<unknown>; drop(owner: string): Promise<unknown> }): PlayerData {
  return {
    anonymousStart: (subject) => queue.move(ANONYMOUS, subject),
    merge: (from, to) => queue.move(from, to),
    delete: (owner) => queue.drop(owner),
  };
}
