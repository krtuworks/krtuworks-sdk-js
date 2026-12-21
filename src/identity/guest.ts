import { DEV_RESOURCE, GUEST_SCOPE } from '../config.js';
import { createDeviceKey, signProof, type DeviceKey, type ProofPurpose } from '../deviceKey.js';
import { KrtuworksError, isKrtuworksError } from '../errors.js';
import { errorOf, form, send } from '../transport.js';
import type { Player } from '../identity.js';
import { DEVICE_KEY_GRANT, PERMANENT_GUEST_REFUSALS, type IdentityMeta, type Plumbing, type StoredKey, type StoredTokens } from './model.js';
import { termsIn } from './terms.js';

function signedOut(): KrtuworksError {
  return new KrtuworksError('signed_out', 'No player is signed in.');
}

type GuestRequest = NonNullable<IdentityMeta['guestRequest']>;
type KeyRefusal = 'deleted' | 'merged' | 'suspended' | 'deletion_pending' | 'sanctioned' | 'other';

function keyRefusal(why: string): KeyRefusal {
  if (why.includes('account_deleted')) return 'deleted';
  if (why.includes('account_merged')) return 'merged';
  if (why.includes('app_suspended')) return 'suspended';
  if (why.includes('account_deletion_pending')) return 'deletion_pending';
  if (why.includes('sanctioned')) return 'sanctioned';
  return 'other';
}

const refusalWords = (err: unknown): string | null => (err instanceof KrtuworksError && err.code === 'invalid_grant' ? String(err.details?.description ?? err.message) : null);

/** The error the game sees for a key the server refused for a reason that does not end the guest: the player can try again, sign in with a Krtuworks ID or start a new guest. */
function keyRefused(err: KrtuworksError, refusal: { thumbprint: string; attempt: number } | null): KrtuworksError {
  const why = String(err.details?.description ?? err.message);
  switch (keyRefusal(why)) {
    case 'suspended':
      return new KrtuworksError('app_suspended', 'The app is frozen for now.', 403, err.retryAfter, err.details);
    case 'deletion_pending':
      return new KrtuworksError('account_deletion_pending', 'This account is waiting to be deleted.', 403);
    case 'sanctioned':
      return new KrtuworksError('sanctioned', 'The player is banned from this app.', 403);
    default:
      return new KrtuworksError('device_key_refused', "This device's guest could not be opened.", 400, null, { description: why, keyThumbprint: refusal?.thumbprint, keyAttempt: refusal?.attempt });
  }
}

/** The device's guest: its key, the proofs it signs and the guest sign-in with it. */
export class DeviceGuest {
  private readonly ctx;
  /**
   * The deleted guest whose key or age answers the store refused to drop: tried again before the next guest operation, never forgotten. It names
   * the key (by thumbprint) and the age answers the cleanup is for: whatever the store holds of another guest by then is not touched.
   */
  private owed: { thumbprint: string; request: GuestRequest | null } | null = null;
  /** The key the last device-key grant went out with and the age answers kept at that moment: what a refusal of that grant is about. */
  private attempt: { thumbprint: string; subject: string | null; request: GuestRequest | null; number: number } | null = null;

  /** The key and the attempt number of the last `device_key_refused` this client threw: what a `startNewGuest()` without a key is about. Under the identity lock. */
  private refused: { thumbprint: string; attempt: number } | null = null;

  constructor(private readonly core: Plumbing) {
    this.ctx = core.ctx;
  }

  private async challenge(purpose: ProofPurpose): Promise<string> {
    const { body, headers } = form({ client_id: this.ctx.opts.clientId, purpose });
    const answer = await send(this.ctx.fetch, this.ctx.clock, `${this.ctx.opts.idOrigin}/oidc/device-key/challenge`, { method: 'POST', headers, body });
    if (answer.status !== 200 || typeof answer.json?.nonce !== 'string') throw errorOf(answer);
    return answer.json.nonce;
  }

  async proofWith(key: DeviceKey, purpose: ProofPurpose): Promise<string> {
    const nonce = await this.challenge(purpose);
    return signProof(key, { nonce, clientId: this.ctx.opts.clientId, purpose, iat: Math.floor(this.ctx.clock.serverNow() / 1000) });
  }

  /** A proof by this device's guest key for one of the guest's own calls (deletion, data copy). */
  async guestProof(purpose: ProofPurpose): Promise<string> {
    const key = await this.ctx.store.get<StoredKey>(this.core.key('deviceKey'));
    if (!key?.known) throw new KrtuworksError('no_guest_key', 'This device holds no guest key.');
    return this.proofWith(key, purpose);
  }

  /** The device-key grant; the caller holds the identity lock. */
  private async deviceKeyGrant(request: IdentityMeta['guestRequest']): Promise<{ tokens: StoredTokens; created: boolean }> {
    let key = await this.ctx.store.get<StoredKey>(this.core.key('deviceKey'));
    if (!key) {
      // Stored before the server hears of it: a lost answer must not leave a guest no key can reach.
      key = { ...(await createDeviceKey()), known: false, subject: null };
      await this.ctx.store.set(this.core.key('deviceKey'), key);
    }
    if (!key.known && !request) throw new KrtuworksError('birth_date_required', 'A new guest needs the age screen: pass birthDate and acceptedTerms.', 400);
    // The attempt is counted in the key's own record before the server is asked: no guest can open with the key without the count having moved past
    // every refusal shown before it, and a store that cannot take the count stops the attempt here.
    key = await this.countAttempt(key);
    this.attempt = { thumbprint: key.thumbprint, subject: key.subject, request: (await this.core.meta()).guestRequest, number: key.attempts ?? 0 };
    const assertion = await this.proofWith(key, 'login');
    const answer = await this.core.token({
      grant_type: DEVICE_KEY_GRANT,
      assertion,
      scope: GUEST_SCOPE,
      resource: DEV_RESOURCE,
      birth_date: key.known ? undefined : request!.birthDate,
      accepted_terms: key.known ? undefined : request!.acceptedTerms,
    });
    if (answer.status !== 200) {
      const err = errorOf(answer);
      if (err.code === 'terms_required') err.details.terms = termsIn(err.message);
      throw err;
    }
    const tokens = this.core.tokensFrom(answer.json, 'guest', null);
    if (!key.known || key.subject !== tokens.subject) await this.ctx.store.set(this.core.key('deviceKey'), { ...key, known: true, subject: tokens.subject });
    // The server says whether this call made the account; an answer without the field (an older server) says no.
    return { tokens, created: answer.json?.created === true };
  }

  /** The key with its attempt count one higher, written to the store; under the identity lock. */
  private async countAttempt(key: StoredKey): Promise<StoredKey> {
    const counted = { ...key, attempts: (key.attempts ?? 0) + 1 };
    try {
      await this.ctx.store.set(this.core.key('deviceKey'), counted);
    } catch {
      throw new KrtuworksError('storage_unavailable', 'This device could not save the change. Try again.');
    }
    return counted;
  }

  /** A guest whose refresh token is gone signs in again with its key; under the identity lock. */
  async again(stored: StoredTokens): Promise<StoredTokens> {
    await this.settleOwed();
    try {
      const { tokens: fresh } = await this.deviceKeyGrant(null);
      // The guest signing in again with its key in place of a refresh: the same sign-in goes on.
      const tokens = fresh.subject === stored.subject ? { ...fresh, signIn: stored.signIn } : fresh;
      await this.core.adopt(tokens);
      return tokens;
    } catch (err) {
      const e = err as KrtuworksError;
      if (e.code !== 'invalid_grant' && e.code !== 'birth_date_required') throw err;
      const why = String(e.details?.description ?? e.message);
      if (why.includes('account_merged')) return this.core.markMergedLocked(stored.subject, null);
      // A frozen app keeps its grants, as for a refresh refused for the same reason.
      if (why.includes('app_suspended')) throw err;
      if (keyRefusal(why) === 'deleted') {
        await this.forgetDeletedGuest(stored.subject, stored.signIn);
        throw new KrtuworksError('account_deleted', 'This account was deleted.', 401);
      }
      await this.core.adopt(null);
      if (why.includes('account_deletion_pending')) {
        this.core.emit({ type: 'deletion_pending' });
        throw new KrtuworksError('account_deletion_pending', 'This account is waiting to be deleted.', 403);
      }
      if (why.includes('sanctioned')) {
        this.core.emit({ type: 'sanctioned', reason: null });
        throw new KrtuworksError('sanctioned', 'The player is banned from this app.', 403);
      }
      // A guest without its key has no way back in: the player is told they are signed out, not the grant's own words.
      this.core.emit({ type: 'signed_out', reason: e.code === 'birth_date_required' ? 'signed_out' : why });
      throw signedOut();
    }
  }

  /**
   * The server says this device's guest account is deleted: the note that its data is to be erased is written first, then the player ends in
   * this process (and its stored identity goes, kept when the note could not be written, so the next launch is told again), the game is told
   * once (with the subject, so everything the device kept for that player goes) and the key and the kept age answers are dropped. A store that
   * refuses any of those steps never keeps the player: what is left is owed and tried again at the next guest operation. Only what belongs to the
   * deleted guest goes: a record another client wrote meanwhile for another guest stays. Under the identity lock.
   */
  private async forgetDeletedGuest(subject: string | null, signIn?: string): Promise<void> {
    const attempt = this.attempt;
    if (await this.core.noteDeleted(subject)) {
      await this.core.adopt(null, { subject, signIn });
      if (attempt) this.owed = { thumbprint: attempt.thumbprint, request: attempt.request };
      await this.settleOwed();
    } else {
      this.core.endInMemory();
    }
    this.core.announceDeleted(subject ?? `key:${attempt?.thumbprint ?? ''}`, subject);
  }

  /** The guest became a Krtuworks ID: its key is retired. A store that refuses leaves the removal owed, tried again before the next guest operation. */
  async retireKey(thumbprint: string): Promise<void> {
    await this.settleOwed();
    this.owed = { thumbprint, request: null };
    await this.settleOwed();
  }

  /**
   * Drops the key and the kept age answers of a deleted guest; what the store refuses stays owed. The key goes only while the store still holds the
   * deleted guest's key, the answers only while they are the ones kept then and no other guest's key stands. Under the identity lock.
   */
  private async settleOwed(): Promise<void> {
    const owed = this.owed;
    if (!owed) return;
    let done = true;
    let another = false;
    try {
      const key = await this.ctx.store.get<StoredKey>(this.core.key('deviceKey'));
      if (key?.thumbprint === owed.thumbprint) await this.ctx.store.delete(this.core.key('deviceKey'));
      else another = key !== undefined;
    } catch {
      done = false;
    }
    try {
      const meta = await this.core.meta();
      const kept = meta.guestRequest;
      if (!another && owed.request && kept && kept.birthDate === owed.request.birthDate && kept.acceptedTerms === owed.request.acceptedTerms) {
        meta.guestRequest = null;
        await this.core.saveMeta(meta);
      }
    } catch {
      done = false;
    }
    if (done) this.owed = null;
  }

  /**
   * Keeps the age answers the new guest is made with (the ones given with the call, else the ones kept for it) before the next network step: a
   * transient failure there, with or without a store that refuses the key's removal, leaves them for the retry. They belong to the new guest, so
   * the cleanup still owed for the deleted one no longer names them. Under the identity lock.
   */
  private async keepForNewGuest(request: GuestRequest | null): Promise<void> {
    const meta = await this.core.meta();
    meta.guestRequest = request;
    await this.core.saveMeta(meta);
    if (this.owed) this.owed = { ...this.owed, request: null };
  }

  /**
   * The player chose to start again as a new guest after the server refused this device's key: the key is dropped (the old
   * guest stays on the server, and what the device kept for it stays on the device) and the next guest starts at the age screen.
   * The choice is about one refusal: the key it named (`refusedKey` of the call, else the one remembered from the refusal this client threw) and the attempt
   * number the refusal carried (`refusedAttempt`, `details.keyAttempt` of the error; for the key this client remembers, else its own). The key goes only
   * while the device still holds that key and no attempt with it was made after that refusal: a guest opened since (here or in another client), a later
   * refusal, a choice from a screen that is out of date, another key, an attempt number the call cannot name, or a store that does not answer all keep it.
   * Only a client that never threw a refusal drops whatever key the device holds. Nothing is dropped while a guest is signed in: sign out first.
   */
  async startNewGuest(refusedKey?: string, refusedAttempt?: number): Promise<void> {
    await this.core.locked(async () => {
      // The refusal this client remembers is let go only when it dropped the key: a first attempt the store failed, and a choice from a screen that is out of date, leave it, so no later call without a key drops another guest's key.
      await this.settleOwed();
      const about = refusedKey ?? this.refused?.thumbprint;
      const attempt = refusedAttempt ?? (this.refused && this.refused.thumbprint === about ? this.refused.attempt : undefined);
      // A key kept because its deleted guest's erasure note could not be written goes only once the note is.
      const kept = await this.ctx.store.get<StoredKey>(this.core.key('deviceKey'));
      const standing = about === undefined || (kept?.thumbprint === about && attempt !== undefined && (kept.attempts ?? 0) === attempt);
      // The key is not the one refused, or an attempt was made with it since that refusal (a guest opened, here or in another client), or a guest is signed in with it now: it is that guest's way back and stays.
      if (!standing || (kept && (await this.core.storedTokens())?.kind === 'guest')) return;
      if (!(await this.core.noteIfRetained(kept?.subject ?? null))) {
        throw new KrtuworksError('storage_unavailable', 'This device could not save the change. Try again.');
      }
      await this.ctx.store.delete(this.core.key('deviceKey'));
      const meta = await this.core.meta();
      meta.guestRequest = null;
      await this.core.saveMeta(meta);
      this.refused = null;
    });
  }

  /**
   * Plays as a guest: the device's key, made now if there is none. A new guest needs the age screen's
   * answers (13 or older, the current terms); they are kept and tried again on later launches when the
   * server could not make the guest now. A sign-in the player starts meanwhile wins: this
   * guest is then not used.
   */
  async signInAsGuest(input: { birthDate?: string; acceptedTerms?: string } = {}): Promise<Player> {
    // The terms are the ones the player accepted on the screen the game showed: they are never made up here.
    if (input.birthDate && !input.acceptedTerms) throw new KrtuworksError('birth_date_required', 'A birth date comes with the terms the player accepted: pass acceptedTerms.', 400);
    const epoch = (await this.core.meta()).epoch;
    const intent = this.core.intent();
    const result = await this.core.locked(async () => {
      await this.settleOwed();
      const current = await this.core.storedTokens();
      if (current) {
        await this.core.adoptFromAnotherTab(current);
        return { player: this.core.player()!, created: false, fresh: false };
      }
      let before = await this.core.meta();
      // Terms alone update a request already kept (the terms moved); with no date of birth there is nothing to ask with.
      const kept = before.guestRequest;
      const birthDate = input.birthDate ?? kept?.birthDate;
      if (birthDate && input.acceptedTerms) {
        before.guestRequest = { birthDate, acceptedTerms: input.acceptedTerms };
        await this.core.saveMeta(before);
      }
      let granted;
      let request = before.guestRequest;
      for (let deleted = false; ; ) {
        try {
          granted = await this.deviceKeyGrant(request);
          break;
        } catch (err) {
          const why = refusalWords(err);
          if (why !== null && keyRefusal(why) === 'deleted' && !deleted) {
            // The guest this device's key belongs to is gone: it starts again from the age screen (or from the answers given with this call).
            deleted = true;
            await this.forgetDeletedGuest(this.attempt?.subject ?? null);
            // Kept before the next network step: a transient failure there leaves these answers (and only these) for the retry.
            request = input.birthDate && input.acceptedTerms ? { birthDate: input.birthDate, acceptedTerms: input.acceptedTerms } : request;
            await this.keepForNewGuest(request);
            before = await this.core.meta();
            continue;
          }
          // A refusal that no retry changes ends the request: it is not tried again at every launch.
          if (isKrtuworksError(err) && PERMANENT_GUEST_REFUSALS.has(err.code) && before.guestRequest) {
            before.guestRequest = null;
            await this.core.saveMeta(before);
          }
          const named = this.attempt ? { thumbprint: this.attempt.thumbprint, attempt: this.attempt.number } : null;
          const refusal = why === null ? err : keyRefused(err as KrtuworksError, named);
          if (isKrtuworksError(refusal, 'device_key_refused')) this.refused = named;
          throw refusal;
        }
      }
      const now = await this.core.meta();
      if (now.epoch !== epoch || this.core.intent() !== intent) throw new KrtuworksError('context_changed', 'A sign-in started while the guest was being made; the guest was not used.');
      now.guestRequest = null;
      await this.core.saveMeta(now);
      await this.core.adopt(granted.tokens);
      // The tokens are the commit point: what follows is memory only, so the call cannot fail after the session exists and the event is never lost.
      return { player: this.core.player()!, created: granted.created, fresh: true };
    });
    if (result.fresh) this.core.emit({ type: 'guest', player: result.player, created: result.created });
    return result.player;
  }
}
