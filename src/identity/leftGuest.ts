import type { IdentityMeta, StoredTokens } from './model.js';

/**
 * After a sign-in: the guest whose proof the sign-in carried (`carried`, the subject of the key that signed it) waits for the merge check of the
 * player who signed in when that is another player. A guest left behind without being carried is never merged, so it never waits. Only what the
 * sign-in carried and who it made decide: not the player the store held at that moment, which another tab may have changed. Returns the owner
 * that now waits, or null.
 */
export function noteLeftGuest(meta: IdentityMeta, next: StoredTokens, carried: string | null): string | null {
  if (carried === null || carried === next.subject) return null;
  if (!meta.waitingOwners.includes(carried)) meta.waitingOwners.push(carried);
  return carried;
}
