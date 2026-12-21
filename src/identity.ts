import type { Clock } from './clock.js';
import { DEV_RESOURCE, type ResolvedOptions } from './config.js';
import type { ProofPurpose } from './deviceKey.js';
import { KrtuworksError } from './errors.js';
import { uuidV4 } from './ids.js';
import { jwtClaims } from './jwt.js';
import { ErasureNote } from './erasureNote.js';
import { IdentityNotices } from './identity/notices.js';
import type { KrtuStore } from './store.js';
import { errorOf, form, send, type Answer } from './transport.js';
import { DeviceGuest } from './identity/guest.js';
import { REFRESH_EARLY_MS, type EndedSession, type IdentityMeta, type Plumbing, type StoredKey, type StoredTokens } from './identity/model.js';
import { WebSignIn } from './identity/web.js';

export { DEVICE_KEY_GRANT } from './identity/model.js';
export { termsIn } from './identity/terms.js';

export type PlayerKind = 'guest' | 'account';

export interface Player {
  kind: PlayerKind;
  /** The id this app knows the player by: the same on every device, never the Krtuworks ID itself. */
  subject: string;
  username: string | null;
  picture: string | null;
}

/** Whom a sign-out is for, taken when it starts: the player then, that sign-in, and its refresh token. */
export interface SignOutTicket {
  subject: string | null;
  signIn: string | null;
  refreshToken: string | null;
}

export type IdentityChange =
  | { type: 'signed_in'; player: Player; promoted: boolean }
  | { type: 'guest'; player: Player; created: boolean }
  /** `subject`: whose account is gone, with reason `account_deleted`. */
  | { type: 'signed_out'; reason: string; subject?: string }
  | { type: 'merged'; previousSubject: string; mergedInto: string | null }
  | { type: 'deletion_pending' }
  /** The server answered `account_merging`: told once when the merge is seen (`started`) and once when calls go through again (`ended`). */
  | { type: 'merging'; state: 'started' | 'ended' }
  | { type: 'sanctioned'; reason: string | null };

export interface IdentityContext {
  opts: ResolvedOptions;
  store: KrtuStore;
  fetch: typeof fetch;
  clock: Clock;
}

/** The stored record belongs to the session that ended (same subject, and same sign-in when the ended one is named). */
function endsSession(stored: StoredTokens, ended: EndedSession): boolean {
  return ended.subject !== null && stored.subject === ended.subject && (ended.signIn === undefined || stored.signIn === ended.signIn);
}

/** The same stored record, down to the tokens: a newer generation of one player is another record. */
function sameRecord(a: StoredTokens | null, b: StoredTokens | null): boolean {
  if (a === null || b === null) return a === b;
  return a.subject === b.subject && a.signIn === b.signIn && a.accessToken === b.accessToken && a.refreshToken === b.refreshToken;
}

function signedOut(): KrtuworksError {
  return new KrtuworksError('signed_out', 'No player is signed in.');
}

/**
 * Who plays: the tokens, the device's guest key, and every way a player arrives or leaves. One token
 * chain per sign-in client; every write of it happens under one lock (Web Locks across tabs), and a
 * refresh writes its answer only over the refresh token it spent.
 */
export class Identity {
  private tokens: StoredTokens | null = null;
  private refreshing: Promise<StoredTokens> | null = null;
  private readonly notices = new IdentityNotices();
  /** Bumped whenever the signed-in player changes; an answer made for another one is dropped. */
  generation = 0;
  /** The sign-ins the player started in this process. */
  private intents = 0;
  /** The signed-in player's calls are being answered `account_merging`. Per player: another player starts without it. */
  private merging = false;
  /**
   * Tokens (or a sign-out) the store refused to take, written again before the next refresh reads the store. `over` is the stored record the write was
   * to replace and `ended` the session a removal was for: the write is made again only while the store still holds `over`, so what another client
   * wrote since (another player, or a newer generation of the same one) is never overwritten or removed.
   */
  private unsaved: { tokens: StoredTokens | null; over: StoredTokens | null; ended: EndedSession | null } | null = null;
  /** Deleted accounts the game was told of in this process, by subject (or by key when no subject is known): each is told once however often its cleanup is tried. */
  private readonly announced = new Set<string>();

  /** Accounts the server said are deleted whose identity stays on the device because their erasure note could not be written: not signed in again in this launch, the next launch is told again. */
  private readonly retained = new Set<string>();
  /** Subjects stored on the device that are not to play or refresh in this process: named by the erasure note, or the note could not be read. */
  private readonly withheld = new Set<string>();
  /** Owners whose merge check the store refused to record: read back with the stored ones and written with the next meta save. */
  private readonly owedOwners = new Set<string>();
  private readonly note: ErasureNote;

  private readonly guest: DeviceGuest;
  private readonly web: WebSignIn;

  constructor(private readonly ctx: IdentityContext) {
    this.note = new ErasureNote(ctx.store, ctx.opts.clientId);
    const core: Plumbing = {
      ctx,
      key: (name) => this.key(name),
      locked: (run) => this.locked(run),
      issuer: () => this.issuer,
      tokens: () => this.tokens,
      player: () => this.player,
      meta: () => this.meta(),
      saveMeta: (meta) => this.saveMeta(meta),
      token: (fields) => this.token(fields),
      tokensFrom: (json, kind, previous, renewal) => this.tokensFrom(json, kind, previous, renewal),
      storedTokens: () => this.storedTokens(),
      adopt: (next, ended) => this.adopt(next, ended),
      adoptFromAnotherTab: (stored) => this.adoptFromAnotherTab(stored),
      announceDeleted: (id, subject) => this.announceDeleted(id, subject),
      noteDeleted: (subject) => this.noteDeleted(subject),
      noteIfRetained: (subject) => this.noteIfRetained(subject),
      endInMemory: () => this.endInMemory(),
      emit: (change) => this.emit(change),
      intent: () => this.intents,
      startIntent: () => {
        this.intents += 1;
      },
      oweOwner: (owner) => {
        this.owedOwners.add(owner);
      },
      markMergedLocked: (previousSubject, mergedInto) => this.markMergedLocked(previousSubject, mergedInto),
    };
    this.guest = new DeviceGuest(core);
    this.web = new WebSignIn(core, this.guest);
  }

  private key(name: string): string {
    return `krtu:${this.ctx.opts.clientId}:${name}`;
  }

  private get lockName(): string {
    return `krtu:${this.ctx.opts.clientId}:identity`;
  }

  private get issuer(): string {
    return `${this.ctx.opts.idOrigin}/oidc`;
  }

  /**
   * Reads who played last. A subject the erasure note names is never a player: its identity stayed only because the store refused to remove it,
   * and it is removed again here (the note keeps the erasure going whether or not that works). A note that cannot be read leaves the stored
   * identity unjudged: it is not the player of this launch, and nothing of it is removed.
   */
  async load(): Promise<Player | null> {
    // Reading the stored identity, judging it by the note and removing it is one step under the identity lock: a sign-in another client writes
    // meanwhile is never taken for the identity read before it.
    await this.locked(async () => {
      const stored = (await this.ctx.store.get<StoredTokens>(this.key('tokens'))) ?? null;
      const named = stored ? await this.note.named().catch(() => null) : [];
      this.tokens = stored;
      if (stored && named === null) {
        this.withheld.add(stored.subject);
        this.tokens = null;
      } else if (stored && named?.includes(stored.subject)) {
        this.tokens = null;
        try {
          await this.ctx.store.delete(this.key('tokens'));
        } catch {
          this.withheld.add(stored.subject);
        }
      }
    });
    return this.player;
  }

  /**
   * The identity the device keeps of the deleted account `subject` (its tokens, its device key and its place among the owners waiting for a merge check) is gone, or is another player's. False when
   * the store refuses: the erasure note then stays. Under the identity lock, so a sign-in meanwhile is never taken for the deleted one.
   */
  async release(subject: string): Promise<boolean> {
    return this.locked(async () => {
      try {
        for (const name of ['tokens', 'deviceKey']) {
          const stored = await this.ctx.store.get<{ subject: string | null }>(this.key(name));
          if (stored?.subject === subject) await this.ctx.store.delete(this.key(name));
        }
        // The account's place among the owners waiting for a merge check goes with it: its data is erased, there is nothing left to move.
        this.owedOwners.delete(subject);
        const meta = await this.meta();
        if (meta.waitingOwners.includes(subject)) {
          meta.waitingOwners = meta.waitingOwners.filter((s) => s !== subject);
          await this.saveMeta(meta);
        }
        if (this.unsaved && this.unsaved.tokens === null) this.unsaved = null;
        this.withheld.delete(subject);
        return true;
      } catch {
        return false;
      }
    });
  }

  get player(): Player | null {
    const t = this.tokens;
    return t ? { kind: t.kind, subject: t.subject, username: t.username, picture: t.picture } : null;
  }

  /** The server said the account of a player who is not the one signed in is deleted: told once per subject. */
  onDeleted(listener: (subject: string) => void): () => void {
    return this.notices.onDeleted(listener);
  }

  onChange(listener: (change: IdentityChange) => void): () => void {
    return this.notices.onChange(listener);
  }

  /** Resolves once the listeners heard every change told before the call: a sign-in may return before they did (its notice waits behind an identity section open elsewhere). */
  heard(): Promise<void> {
    return this.notices.heard();
  }

  /** How many changes were told so far: a wait that ends with more told than it began with has more to wait for. */
  get toldSoFar(): number {
    return this.notices.toldSoFar;
  }

  /** Tells the app of a change, in the order the state changed: after the identity lock when it is called under it. */
  private emit(change: IdentityChange): void {
    this.notices.tell(change);
  }

  /** Runs `run` under the identity lock; what the app is to be told in it is delivered after the lock is released. */
  private locked<T>(run: () => Promise<T>): Promise<T> {
    return this.notices.locked(this.lockName, run);
  }

  async meta(): Promise<IdentityMeta> {
    const meta = await this.ctx.store.get<IdentityMeta>(this.key('meta'));
    const waitingOwners = [...(meta?.waitingOwners ?? [])];
    for (const owner of this.owedOwners) if (!waitingOwners.includes(owner)) waitingOwners.push(owner);
    return { epoch: meta?.epoch ?? 0, waitingOwners, guestRequest: meta?.guestRequest ?? null };
  }

  private async saveMeta(meta: IdentityMeta): Promise<void> {
    await this.ctx.store.set(this.key('meta'), meta);
    this.owedOwners.clear();
  }

  /** The owners whose queues wait for a merge check, with the one to drop once it is answered. */
  async waitingOwners(): Promise<string[]> {
    return (await this.meta()).waitingOwners;
  }

  /**
   * `subject` no longer waits. With `retiredKey` the merge is settled and the key of that guest (retired by the server) goes too; without it the
   * guest plays on this device again, or the entry named nobody, and its key is its own.
   */
  async forgetWaitingOwner(subject: string, retiredKey = false): Promise<void> {
    await this.locked(async () => {
      const meta = await this.meta();
      meta.waitingOwners = meta.waitingOwners.filter((s) => s !== subject);
      this.owedOwners.delete(subject);
      await this.saveMeta(meta);
      const key = await this.ctx.store.get<StoredKey>(this.key('deviceKey'));
      if (retiredKey && key?.subject === subject) await this.ctx.store.delete(this.key('deviceKey'));
    });
  }

  /**
   * Writes who is signed in (or nobody); a different player bumps the generation. `ended`: the session a removal is for; a stored record of
   * another session (written by another client meanwhile) stays.
   */
  private async adopt(next: StoredTokens | null, ended: EndedSession | null = null): Promise<void> {
    const prior = this.tokens;
    // Memory first: a refresh token is single use, so tokens the server just handed out exist nowhere else. A
    // store that fails to write them must not leave this session holding the spent ones.
    if ((this.tokens?.subject ?? null) !== (next?.subject ?? null)) {
      this.generation += 1;
      this.merging = false;
    }
    this.tokens = next;
    if (next) this.withheld.delete(next.subject);
    await this.persist(next, ended, prior);
  }

  /**
   * The account of `subject` is deleted: the note that its data is to be erased is written before anything of its identity leaves the device.
   * True when the note is durable and the identity may go; false when the store refused it: the identity then stays stored, so a later launch is told
   * `account_deleted` again and erases again. A player who is told nothing different: the session ends in memory either way.
   */
  private async noteDeleted(subject: string | null): Promise<boolean> {
    if (subject === null) return true;
    const noted = await this.note.settle(subject, true);
    if (noted) this.retained.delete(subject);
    else this.retained.add(subject);
    return noted;
  }

  private async noteIfRetained(subject: string | null): Promise<boolean> {
    return subject === null || !this.retained.has(subject) || this.noteDeleted(subject);
  }

  /** Ends the session of the signed-in player in memory only: what the store holds of it stays. */
  private endInMemory(): void {
    if (this.tokens !== null) {
      this.generation += 1;
      this.merging = false;
    }
    this.tokens = null;
    this.unsaved = null;
  }

  /**
   * Writes the tokens to the store; a failed write is kept to be written again, and read from here meanwhile. The one token slot holds the
   * identity of a deleted account whose note the store refused: nothing overwrites or removes it before that note is written (tried again here),
   * so the device always holds the note or that identity. A removal for `ended` leaves a stored record of another session.
   */
  private async persist(next: StoredTokens | null, ended: EndedSession | null = null, prior: StoredTokens | null = null): Promise<void> {
    let seen: StoredTokens | null | undefined;
    try {
      seen = (await this.ctx.store.get<StoredTokens>(this.key('tokens'))) ?? null;
      const kept = seen !== null && this.retained.has(seen.subject) ? seen.subject : null;
      const safe = kept === null || (await this.noteDeleted(kept));
      if (next) {
        if (!safe) throw new KrtuworksError('storage_unavailable', 'The stored identity of a deleted account is still needed.');
        await this.ctx.store.set(this.key('tokens'), next);
      } else if (safe && seen !== null && (ended === null || endsSession(seen, ended))) {
        await this.ctx.store.delete(this.key('tokens'));
      }
      this.unsaved = null;
    } catch {
      this.unsaved = { tokens: next, over: seen === undefined ? prior : seen, ended };
    }
  }

  /** Writes again what a failed write held, unless the store has changed since: then what is stored is the newer state and the held write is dropped. */
  private async replayUnsaved(): Promise<void> {
    const held = this.unsaved!;
    let seen: StoredTokens | null;
    try {
      seen = (await this.ctx.store.get<StoredTokens>(this.key('tokens'))) ?? null;
    } catch {
      return;
    }
    if (sameRecord(seen, held.over) || sameRecord(seen, held.tokens)) await this.persist(held.tokens, held.ended, held.over);
    else this.unsaved = null;
  }

  /** The tokens as the next refresh must see them: the ones a failed write still holds, else the store's. */
  private async storedTokens(): Promise<StoredTokens | null> {
    if (this.unsaved) await this.replayUnsaved();
    if (this.unsaved) return this.unsaved.tokens;
    const stored = (await this.ctx.store.get<StoredTokens>(this.key('tokens'))) ?? null;
    return stored !== null && (this.retained.has(stored.subject) || this.withheld.has(stored.subject)) ? null : stored;
  }

  // ── Tokens ──────────────────────────────────────────────────────────────

  /**
   * A valid access token, refreshed first when it is about to expire (or `force`: the server said it was).
   * One refresh at a time in this tab (single flight) and across tabs (the lock).
   */
  async accessToken(force = false): Promise<string> {
    return (await this.credentials(force)).accessToken;
  }

  /**
   * The access token together with the player it belongs to, read from the same stored tokens: a refresh
   * may hand back another player's tokens (another tab signed in meanwhile), and only the pair says whose.
   */
  async credentials(force = false): Promise<{ accessToken: string; subject: string }> {
    const t = this.tokens;
    if (!t) throw signedOut();
    if (!force && t.accessExpiresAt - REFRESH_EARLY_MS > this.ctx.clock.serverNow()) return { accessToken: t.accessToken, subject: t.subject };
    this.refreshing ??= this.refresh(t.accessToken).finally(() => {
      this.refreshing = null;
    });
    const next = await this.refreshing;
    return { accessToken: next.accessToken, subject: next.subject };
  }

  private async token(fields: Record<string, string | undefined>): Promise<Answer> {
    const { body, headers } = form({ client_id: this.ctx.opts.clientId, ...fields });
    return send(this.ctx.fetch, this.ctx.clock, `${this.ctx.opts.idOrigin}/oidc/token`, { method: 'POST', headers, body });
  }

  /** `renewal`: the same sign-in going on (a refresh), which keeps its `signIn`; anything else is a new sign-in. */
  private tokensFrom(json: Record<string, unknown> | null, kind: PlayerKind, previous: StoredTokens | null, renewal = false): StoredTokens {
    const access = json?.access_token;
    if (typeof access !== 'string' || access === '') throw new KrtuworksError('invalid_response', 'The token answer carries no access token.');
    const claims = jwtClaims(access);
    const id = typeof json?.id_token === 'string' ? jwtClaims(json.id_token) : null;
    const subject = String(claims.sub ?? id?.sub ?? '');
    if (!subject) throw new KrtuworksError('invalid_response', 'The access token names no player.');
    const exp = typeof claims.exp === 'number' ? claims.exp * 1000 : this.ctx.clock.serverNow() + 600_000;
    const sameSubject = previous?.subject === subject;
    return {
      kind,
      subject,
      username: typeof id?.preferred_username === 'string' ? id.preferred_username : sameSubject ? previous!.username : null,
      picture: typeof id?.picture === 'string' ? id.picture : sameSubject ? previous!.picture : null,
      accessToken: access,
      accessExpiresAt: exp,
      refreshToken: typeof json?.refresh_token === 'string' ? json.refresh_token : sameSubject ? previous!.refreshToken : null,
      // A refresh keeps the sign-in as it is, also one stored before sign-ins were marked (none).
      signIn: renewal && sameSubject ? previous!.signIn : uuidV4(),
    };
  }

  /** Tokens another tab wrote for a different player are taken up like a sign-in here: the app and the client are told. */
  private async adoptFromAnotherTab(stored: StoredTokens): Promise<void> {
    const changed = this.tokens?.subject !== stored.subject;
    await this.adopt(stored);
    if (!changed) return;
    const player = this.player!;
    this.emit(player.kind === 'guest' ? { type: 'guest', player, created: false } : { type: 'signed_in', player, promoted: false });
  }

  private async refresh(usedAccess: string): Promise<StoredTokens> {
    return this.locked(async () => {
      const stored = await this.storedTokens();
      if (!stored) {
        // Another tab signed out: this tab follows it, and the app hears it as it would from its own sign-out.
        const hadPlayer = this.tokens !== null;
        await this.adopt(null);
        if (hadPlayer) this.emit({ type: 'signed_out', reason: 'signed_out' });
        throw signedOut();
      }
      if (stored.accessToken !== usedAccess && stored.accessExpiresAt - REFRESH_EARLY_MS > this.ctx.clock.serverNow()) {
        await this.adoptFromAnotherTab(stored);
        return stored;
      }
      if (stored.subject !== this.tokens?.subject) await this.adoptFromAnotherTab(stored);
      if (!stored.refreshToken) {
        if (stored.kind === 'guest') return this.guest.again(stored);
        await this.adopt(null);
        this.emit({ type: 'signed_out', reason: 'expired' });
        throw signedOut();
      }
      const answer = await this.token({ grant_type: 'refresh_token', refresh_token: stored.refreshToken, resource: DEV_RESOURCE });
      if (answer.status === 200) {
        const next = this.tokensFrom(answer.json, stored.kind, stored, true);
        await this.adopt(next);
        return next;
      }
      return this.refused(stored, errorOf(answer));
    });
  }

  /** A refresh the server refused, read by what it says; under the identity lock. */
  private async refused(stored: StoredTokens, err: KrtuworksError): Promise<StoredTokens> {
    if (err.code !== 'invalid_grant') throw err;
    const why = String(err.details.description ?? err.message);
    if (why.includes('account_merged')) return this.markMergedLocked(stored.subject, null);
    // A frozen app keeps its grants: the same refresh token works again once it is resumed.
    if (why.includes('app_suspended')) throw err;
    if (stored.kind !== 'guest' && why.includes('account_deleted')) {
      await this.endDeleted(stored.subject);
      throw new KrtuworksError('account_deleted', 'This account was deleted.', 401);
    }
    const ended = why.includes('sanctioned') || why.includes('account_deletion_pending');
    // Revoked or expired: a guest signs in again with its key, and keeps its tokens until that grant has answered.
    if (stored.kind === 'guest' && !ended) return this.guest.again(stored);
    await this.adopt(null);
    if (why.includes('sanctioned')) {
      this.emit({ type: 'sanctioned', reason: null });
      throw new KrtuworksError('sanctioned', 'The player is banned from this app.', 403);
    }
    if (why.includes('account_deletion_pending')) {
      this.emit({ type: 'deletion_pending' });
      throw new KrtuworksError('account_deletion_pending', 'This account is waiting to be deleted.', 403);
    }
    this.emit({ type: 'signed_out', reason: why });
    throw signedOut();
  }

  /**
   * The merged player's queues wait for the merge check. Only when that player is still the signed-in one
   * are its tokens dropped and the app told: a late answer for a player who already left must not sign
   * out the one who plays now.
   */
  private async markMergedLocked(previousSubject: string, mergedInto: string | null): Promise<never> {
    const meta = await this.meta();
    if (!meta.waitingOwners.includes(previousSubject)) meta.waitingOwners.push(previousSubject);
    // The server's word ends the player here whatever the store says; a refused record of the owner is written with the next meta save.
    await this.saveMeta(meta).catch(() => this.owedOwners.add(previousSubject));
    const stored = await this.storedTokens();
    if (stored?.subject === previousSubject) {
      await this.adopt(null);
      this.emit({ type: 'merged', previousSubject, mergedInto });
    }
    throw new KrtuworksError('account_merged', 'This account was merged into another one; sign in with it.', 401, null, { mergedInto });
  }

  /** Tells the app once per episode that the account is being merged, and once when it is over. */
  noteMerging(owner: string, on: boolean): void {
    if (this.tokens?.subject !== owner || this.merging === on) return;
    this.merging = on;
    this.emit({ type: 'merging', state: on ? 'started' : 'ended' });
  }

  /** The server said a player's account went into another one (401 account_merged on that player's call). */
  async markMerged(previousSubject: string, mergedInto: string | null): Promise<never> {
    return this.locked(() => this.markMergedLocked(previousSubject, mergedInto));
  }

  /**
   * The server said a player's account is deleted (401 account_deleted on that player's call). When that
   * player is still the signed-in one, its tokens go and the app is told, with the subject so the
   * queues made for it are dropped.
   */
  async markDeleted(subject: string): Promise<void> {
    await this.locked(async () => {
      const stored = await this.storedTokens();
      if (stored?.subject === subject) {
        await this.endDeleted(subject);
      } else if (this.tokens?.subject === subject) {
        // Another tab moved the store on while this instance still plays the deleted player: it ends here, follows the store and tells the game, and what the device kept for the account is erased.
        this.endInMemory();
        this.announceDeleted(subject, subject);
        if (stored) await this.adoptFromAnotherTab(stored);
      } else {
        this.tellLeftDeleted(subject);
      }
    });
  }

  /** The account of `subject` is deleted: its note first, then the player goes (the stored identity with it; kept when the note could not be written), then the app is told. Under the identity lock. */
  private async endDeleted(subject: string): Promise<void> {
    if (await this.noteDeleted(subject)) await this.adopt(null, { subject });
    else this.endInMemory();
    this.announceDeleted(subject, subject);
  }

  /** A player who already left is deleted: the app is not told (it is playing another player), what the device kept for the account is erased. Once per subject. */
  private tellLeftDeleted(subject: string): void {
    if (this.announced.has(subject)) return;
    this.announced.add(subject);
    this.notices.tellDeleted(subject);
  }

  private announceDeleted(id: string, subject: string | null): void {
    if (this.announced.has(id)) return;
    this.announced.add(id);
    this.emit({ type: 'signed_out', reason: 'account_deleted', ...(subject ? { subject } : {}) });
  }

  // ── Guests (device key) and the sign-in with Krtuworks ID ─────────────────

  /** A proof by this device's guest key for one of the guest's own calls (deletion, data copy). */
  async guestProof(purpose: ProofPurpose): Promise<string> {
    return this.guest.guestProof(purpose);
  }

  /** After the server refused this device's guest key: forgets the key so the next guest is a new one (the age screen). The old guest stays on the server and the device keeps what it kept for it. */
  async startNewGuest(refusedKey?: string, refusedAttempt?: number): Promise<void> {
    return this.guest.startNewGuest(refusedKey, refusedAttempt);
  }

  /**
   * Plays as a guest: the device's key, made now if there is none. A new guest needs the age screen's
   * answers (13 or older, the current terms); they are kept and tried again on later launches when the
   * server could not make the guest now. A sign-in the player starts meanwhile wins: this
   * guest is then not used.
   */
  async signInAsGuest(input: { birthDate?: string; acceptedTerms?: string } = {}): Promise<Player> {
    return this.guest.signInAsGuest(input);
  }

  /**
   * The address to send the player to. A guest playing on this device is carried along (`krtu_guest`):
   * a new Krtuworks ID made there IS this guest, and signing in to an existing one folds the guest into
   * it. Starting a sign-in bumps the epoch, so a guest still being made in the background is not used.
   * When the guest's proof cannot be made (offline, refused) the sign-in does not start: it throws
   * `guest_carry_failed`, so the game can try again or sign in on purpose with `carryGuest: false`.
   */
  async beginSignIn(options: { redirectUri?: string; carryGuest?: boolean } = {}): Promise<string> {
    return this.web.beginSignIn(options);
  }

  /** Finishes a sign-in from the address the player came back to. */
  async completeSignIn(callbackUrl: string | URL): Promise<Player> {
    return this.web.completeSignIn(callbackUrl);
  }

  /** Forgets the player on this device (a guest's key stays: signing in as the guest again reaches it). */
  async signOut(): Promise<void> {
    await this.finishSignOut(await this.beginSignOut());
  }

  /** The sign-in a sign-out was started for is still the one this instance plays with. */
  holds(ticket: SignOutTicket): boolean {
    return (this.tokens?.subject ?? null) === ticket.subject && (this.tokens?.signIn ?? null) === ticket.signIn;
  }

  /**
   * The first half of a sign-out, before the caller's own work (sending the queue, ending the session):
   * sign-ins and guests started before it are stopped now, and it names the player it is for.
   */
  async beginSignOut(): Promise<SignOutTicket> {
    return this.locked(async () => {
      const meta = await this.meta();
      meta.epoch += 1;
      meta.guestRequest = null;
      await this.saveMeta(meta);
      const stored = await this.storedTokens();
      return { subject: stored?.subject ?? null, signIn: stored?.signIn ?? null, refreshToken: stored?.refreshToken ?? null };
    });
  }

  /**
   * The second half: forgets the player the sign-out was started for. A player who signed in while the
   * caller was busy stays signed in; the old player's token is revoked unless the newer sign-in is of the same player (its grant is the same). Says whether it signed out.
   */
  async finishSignOut(ticket: SignOutTicket): Promise<boolean> {
    // The revocation is sent under the identity lock: it ends the grant of the token, and a sign-in of the same player reuses that grant, so a
    // sign-in must not be able to complete between the check and the answer (the revocation would then end the session it just made).
    return this.locked(async () => {
      const stored = await this.storedTokens();
      // A sign-in made while the caller was busy, of another player or of the same one, stays.
      if ((stored?.subject ?? null) !== ticket.subject || (stored?.signIn ?? null) !== ticket.signIn) {
        // A newer sign-in of the same player lives on the grant this token belongs to: revoking the token would end the new session too.
        await this.revoke(stored !== null && stored.subject === ticket.subject ? null : ticket.refreshToken);
        return false;
      }
      await this.adopt(null);
      // Queued under the lock and delivered after it, in order: a sign-in waiting for the lock is told after this notice, so a late notice never follows a newer sign-in.
      this.emit({ type: 'signed_out', reason: 'signed_out' });
      // The same player may have refreshed meanwhile: the token to revoke is the one held now.
      await this.revoke(stored?.refreshToken ?? null);
      return true;
    });
  }

  /** Asks the server to end the grant of `refreshToken`; an answer that does not come is not an error of the sign-out. */
  private async revoke(refreshToken: string | null): Promise<void> {
    if (!refreshToken) return;
    const { body, headers } = form({ client_id: this.ctx.opts.clientId, token: refreshToken, token_type_hint: 'refresh_token' });
    await send(this.ctx.fetch, this.ctx.clock, `${this.ctx.opts.idOrigin}/oidc/token/revocation`, { method: 'POST', headers, body }).catch(() => undefined);
  }
}
