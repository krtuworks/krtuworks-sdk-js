import type { Answer } from '../transport.js';
import type { DeviceKey } from '../deviceKey.js';
import type { IdentityChange, IdentityContext, Player, PlayerKind } from '../identity.js';

export interface StoredTokens extends Player {
  accessToken: string;
  /** Milliseconds on the server's clock. */
  accessExpiresAt: number;
  refreshToken: string | null;
  /** Made at each sign-in and kept by its refreshes: tells a new sign-in of the same player from a refresh. */
  signIn?: string;
}

/** The device key as stored: `known` once the server has taken it (a lost answer leaves it unknown), with its guest. */
export interface StoredKey extends DeviceKey {
  known: boolean;
  subject: string | null;
  /** The attempts made with this key to open a guest (a request to the server with it); a refusal names the count it was told at, so a choice about it can tell a later attempt. Absent in a key stored before attempts were counted. */
  attempts?: number;
}

export interface IdentityMeta {
  /** Bumped by every sign-in the player starts and every sign-out. */
  epoch: number;
  /** Players whose waiting queues move to the signed-in one once the server confirms a merge. */
  waitingOwners: string[];
  /** The age screen's answers for a guest not made yet: tried again on every launch. */
  guestRequest: { birthDate: string; acceptedTerms: string } | null;
}

/** The session a sign-out or a deletion is for: only a stored record of it goes (a record of this subject, and of this sign-in when it is named). */
export interface EndedSession {
  subject: string | null;
  signIn?: string;
}

export interface PendingSignIn {
  verifier: string;
  nonce: string;
  redirectUri: string;
  epoch: number;
  startedAt: number;
  /** The subject of the guest whose proof this sign-in carried (`krtu_guest`); null when no guest was carried. */
  carried?: string | null;
}

export const DEVICE_KEY_GRANT = 'urn:krtuworks:params:oauth:grant-type:device-key';
export const PENDING_TTL_MS = 10 * 60_000;
export const REFRESH_EARLY_MS = 60_000;
/** Guest answers no retry changes: the age screen's answers were refused for good. */
export const PERMANENT_GUEST_REFUSALS: ReadonlySet<string> = new Set(['too_young', 'invalid_birth_date']);

/** What the sign-in flows need from the identity they belong to: its stored tokens and meta, its lock, the token endpoint and the change notice. */
export interface Plumbing {
  ctx: IdentityContext;
  /** The store key of `name` for this client. */
  key(name: string): string;
  /** Runs `run` under the identity lock; what the app is told in it is delivered after the lock is released. */
  locked<T>(run: () => Promise<T>): Promise<T>;
  issuer(): string;
  /** Who is signed in now, as stored. */
  tokens(): StoredTokens | null;
  player(): Player | null;
  meta(): Promise<IdentityMeta>;
  saveMeta(meta: IdentityMeta): Promise<void>;
  token(fields: Record<string, string | undefined>): Promise<Answer>;
  tokensFrom(json: Record<string, unknown> | null, kind: PlayerKind, previous: StoredTokens | null, renewal?: boolean): StoredTokens;
  /** The tokens as stored (or, after a failed write, as still held to be written). */
  storedTokens(): Promise<StoredTokens | null>;
  adopt(next: StoredTokens | null, ended?: EndedSession): Promise<void>;
  /** Takes up tokens another client stored: a different player is a full identity change (the app and the client are told). */
  adoptFromAnotherTab(stored: StoredTokens): Promise<void>;
  /** Tells the game once that the account behind `id` (the subject, or the key when no subject is known) is deleted. */
  announceDeleted(id: string, subject: string | null): void;
  /** The note that the data of a deleted account is to be erased is written first; false when the store refused it (the identity then stays stored). */
  noteDeleted(subject: string | null): Promise<boolean>;
  /** `noteDeleted` for a subject whose identity was kept for want of the note; true at once for any other. */
  noteIfRetained(subject: string | null): Promise<boolean>;
  /** Ends the session in memory only. */
  endInMemory(): void;
  emit(change: IdentityChange): void;
  /** Counts the sign-ins the player started in this process; a guest made in the background while it moved is not used. */
  intent(): number;
  startIntent(): void;
  /** The store refused to record that `owner`'s queues wait for a merge check: the record is written with the next meta save. */
  oweOwner(owner: string): void;
  markMergedLocked(previousSubject: string, mergedInto: string | null): Promise<never>;
}
