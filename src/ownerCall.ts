import { KrtuworksError } from './errors.js';
import type { Identity } from './identity.js';
import { errorOf, type Answer } from './transport.js';

type Credentials = Pick<Identity, 'credentials' | 'markMerged' | 'markDeleted' | 'player'>;

/** 401 codes that a forced token refresh can cure. */
const REFRESHABLE: ReadonlySet<string> = new Set(['token_expired', 'token_revoked', 'invalid_token']);

/** The error of a call that was dropped (or never sent) because the player is no longer the one it was for. */
export const contextChanged = (): KrtuworksError => new KrtuworksError('context_changed', 'The player changed while the call ran; it was dropped.');

/** The player a call is for: the one it names, else whoever plays now. */
export function callOwner(identity: Pick<Identity, 'player'>, named?: string): string {
  const owner = named ?? identity.player?.subject ?? null;
  if (!owner) throw new KrtuworksError('signed_out', 'No player is signed in.');
  return owner;
}

/** A merged or deleted account named by a 401 is told to the identity. */
async function reportAccountEnd(identity: Credentials, answer: Answer, owner: string): Promise<void> {
  if (answer.status !== 401) return;
  const err = errorOf(answer);
  if (err.code === 'account_merged') await identity.markMerged(owner, typeof err.details.mergedInto === 'string' ? err.details.mergedInto : null);
  if (err.code === 'account_deleted') await identity.markDeleted(owner);
}

async function attempt(identity: Credentials, owner: string, forceRefresh: boolean, send: (accessToken: string) => Promise<Answer>): Promise<Answer> {
  let credentials: { accessToken: string; subject: string };
  try {
    credentials = await identity.credentials(forceRefresh);
  } catch (err) {
    // Raised before the call's own request: a queue must not read it as a refusal of its body.
    if (err instanceof KrtuworksError) err.authLayer = true;
    throw err;
  }
  if (credentials.subject !== owner) throw contextChanged();
  return send(credentials.accessToken);
}

/**
 * Makes a call that carries the player's access token, for `owner`. Every attempt sends only with a token of that
 * player: when the token in hand is another one's (the player changed while it was fetched, or before the retry
 * after a 401), nothing is sent (`context_changed`). An expired or revoked token is refreshed once and the call made
 * again; a merged or deleted account is reported to the identity, from the retried answer too. The caller decides
 * what the answer means and whether it still belongs to the player.
 */
export async function callAsOwner(identity: Credentials, owner: string, send: (accessToken: string) => Promise<Answer>): Promise<Answer> {
  let answer = await attempt(identity, owner, false, send);
  await reportAccountEnd(identity, answer, owner);
  if (answer.status === 401 && REFRESHABLE.has(errorOf(answer).code)) {
    answer = await attempt(identity, owner, true, send);
    await reportAccountEnd(identity, answer, owner);
  }
  return answer;
}
