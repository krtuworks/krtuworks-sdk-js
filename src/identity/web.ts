import { DEV_RESOURCE, PLAYER_SCOPE } from '../config.js';
import { KrtuworksError } from '../errors.js';
import { base64Url, randomToken, sha256 } from '../ids.js';
import { jwtClaims } from '../jwt.js';
import { errorOf } from '../transport.js';
import type { Player } from '../identity.js';
import type { DeviceGuest } from './guest.js';
import { noteLeftGuest } from './leftGuest.js';
import { PENDING_TTL_MS, type PendingSignIn, type Plumbing, type StoredKey } from './model.js';

/** A pending sign-in is good while it is younger than its time limit; a record without a start time is not. */
function withinTtl(pending: PendingSignIn): boolean {
  return Date.now() - pending.startedAt <= PENDING_TTL_MS;
}

/** The sign-in with Krtuworks ID: authorization code with PKCE, and the return from it. */
export class WebSignIn {
  private readonly ctx;

  constructor(
    private readonly core: Plumbing,
    private readonly guest: Pick<DeviceGuest, 'proofWith' | 'retireKey'>,
  ) {
    this.ctx = core.ctx;
  }

  /**
   * The address to send the player to. A guest playing on this device is carried along (`krtu_guest`):
   * a new Krtuworks ID made there IS this guest, and signing in to an existing one folds the guest into
   * it. Starting a sign-in bumps the epoch, so a guest still being made in the background is not used.
   * When the guest's proof cannot be made (offline, refused) the sign-in does not start: it throws
   * `guest_carry_failed`, so the game can try again or sign in on purpose with `carryGuest: false`.
   */
  async beginSignIn(options: { redirectUri?: string; carryGuest?: boolean } = {}): Promise<string> {
    const redirectUri = options.redirectUri ?? this.ctx.opts.redirectUri;
    if (!redirectUri) throw new TypeError('redirectUri is needed: one of the client\'s registered redirect addresses');
    // The epoch this sign-in starts from: a sign-out or another sign-in while the guest's proof is made
    // moves it, and then this one must not start (it would come after the later decision).
    // From here a guest being made in the background is not used: it ends with `context_changed` when it answers.
    this.core.startIntent();
    const seen = (await this.core.meta()).epoch;
    const playing = this.core.tokens();
    let guestProof: string | null = null;
    let carried: string | null = null;
    let carriedKey: string | null = null;
    if (playing?.kind === 'guest' && options.carryGuest !== false) {
      const key = await this.ctx.store.get<StoredKey>(this.core.key('deviceKey'));
      // Going on without the guest would leave its progress behind: the sign-in does not start.
      const carryFailed = (cause?: unknown) =>
        new KrtuworksError('guest_carry_failed', 'The guest could not be carried into the sign-in (offline, refused or without a key). Try again, or sign in on purpose with carryGuest: false.', 0, null, {}, cause);
      if (!key?.known) throw carryFailed();
      // The key's guest is the one carried: a key of another guest than the one this instance plays (another tab changed the device) is not a proof for this player.
      if (key.subject !== playing.subject) throw new KrtuworksError('context_changed', 'The device keeps the key of another guest than the one playing; this sign-in was not started.');
      try {
        guestProof = await this.guest.proofWith(key, 'promote');
      } catch (err) {
        throw carryFailed(err);
      }
      carried = key.subject;
      carriedKey = key.thumbprint;
    }
    const epoch = await this.core.locked(async () => {
      const meta = await this.core.meta();
      if (meta.epoch !== seen) throw new KrtuworksError('context_changed', 'The player signed out or another sign-in started meanwhile; this one was not started.');
      // A player who arrived while this one waited for the lock was not asked about carrying: the sign-in starts again from the player who plays now.
      if ((this.core.tokens()?.subject ?? null) !== (playing?.subject ?? null)) throw new KrtuworksError('context_changed', 'Another player arrived meanwhile; this sign-in was not started.');
      // The key that signed the proof is still the device's key, and still the carried guest's.
      if (carriedKey !== null && (await this.ctx.store.get<StoredKey>(this.core.key('deviceKey')))?.thumbprint !== carriedKey) {
        throw new KrtuworksError('context_changed', 'The device key changed meanwhile; this sign-in was not started.');
      }
      meta.epoch += 1;
      await this.core.saveMeta(meta);
      return meta.epoch;
    });
    const verifier = randomToken(32);
    const state = randomToken(16);
    const nonce = randomToken(16);
    const params = new URLSearchParams({
      client_id: this.ctx.opts.clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: PLAYER_SCOPE,
      // offline_access only counts with prompt=consent (OIDC Core 11); the page shows no consent screen
      // for the app's own players.
      prompt: 'consent',
      resource: DEV_RESOURCE,
      code_challenge: base64Url(await sha256(verifier)),
      code_challenge_method: 'S256',
      state,
      nonce,
    });
    if (guestProof) params.set('krtu_guest', guestProof);
    const pending: PendingSignIn = { verifier, nonce, redirectUri, epoch, startedAt: Date.now(), carried };
    await this.ctx.store.set(this.core.key(`signin:${state}`), pending);
    await this.sweepSignIns();
    return `${this.ctx.opts.idOrigin}/oidc/auth?${params}`;
  }

  /** Forgets the sign-ins the player started and never came back to. */
  private async sweepSignIns(): Promise<void> {
    for (const key of await this.ctx.store.keys(this.core.key('signin:'))) {
      const pending = await this.ctx.store.get<PendingSignIn>(key);
      if (!pending || !withinTtl(pending)) await this.ctx.store.delete(key);
    }
  }

  /** Finishes a sign-in from the address the player came back to. */
  async completeSignIn(callbackUrl: string | URL): Promise<Player> {
    const url = new URL(String(callbackUrl));
    const state = url.searchParams.get('state');
    if (!state) throw new KrtuworksError('invalid_callback', 'The address carries no sign-in.');
    const pending = await this.ctx.store.get<PendingSignIn>(this.core.key(`signin:${state}`));
    await this.ctx.store.delete(this.core.key(`signin:${state}`));
    if (!pending || !withinTtl(pending)) throw new KrtuworksError('invalid_callback', 'This sign-in is unknown or too old: start it again.');
    const error = url.searchParams.get('error');
    if (error) throw new KrtuworksError(error, url.searchParams.get('error_description') ?? 'The sign-in did not finish.', 400);
    const iss = url.searchParams.get('iss');
    if (iss !== null && iss !== this.core.issuer()) throw new KrtuworksError('invalid_callback', 'The answer came from another issuer.');
    const code = url.searchParams.get('code');
    if (!code) throw new KrtuworksError('invalid_callback', 'The address carries no code.');
    const outcome = await this.core.locked(async () => {
      const meta = await this.core.meta();
      if (meta.epoch !== pending.epoch) throw new KrtuworksError('context_changed', 'Another sign-in started after this one; this one was not used.');
      // The code is exchanged under the lock: a sign-out's revocation of the same player's grant is answered before or after it, never in the middle.
      const answer = await this.core.token({ grant_type: 'authorization_code', code, redirect_uri: pending.redirectUri, code_verifier: pending.verifier, resource: DEV_RESOURCE });
      if (answer.status !== 200) throw errorOf(answer);
      this.checkIdToken(answer.json?.id_token, pending.nonce);
      const before = await this.core.storedTokens();
      const next = this.core.tokensFrom(answer.json, 'account', before);
      // The guest became this Krtuworks ID: same player, its key retired by the server.
      const promoted = before?.kind === 'guest' && before.subject === next.subject;
      const retired = promoted ? await this.ctx.store.get<StoredKey>(this.core.key('deviceKey')).catch(() => undefined) : undefined;
      // Signed in to an existing account: the guest that was carried folds into it once the server confirms.
      const waiting = noteLeftGuest(meta, next, pending.carried ?? null);
      meta.guestRequest = null;
      // The account's tokens come first (the code is spent, they exist nowhere else): a record the store refuses is owed and written with the next meta save, a key that cannot be removed now is removed later.
      await this.core.adopt(next);
      await this.core.saveMeta(meta).catch(() => {
        if (waiting !== null) this.core.oweOwner(waiting);
      });
      if (retired) await this.guest.retireKey(retired.thumbprint);
      return { player: this.core.player()!, promoted };
    });
    this.core.emit({ type: 'signed_in', player: outcome.player, promoted: outcome.promoted });
    return outcome.player;
  }

  /** OIDC Core 3.1.3.7 for a token straight from the token endpoint over TLS: issuer, audience, nonce, time. */
  private checkIdToken(idToken: unknown, nonce: string): void {
    if (typeof idToken !== 'string') throw new KrtuworksError('invalid_response', 'The sign-in answer carries no ID token.');
    const claims = jwtClaims(idToken);
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    const fresh = typeof claims.exp === 'number' && claims.exp * 1000 > this.ctx.clock.serverNow() - 60_000;
    if (claims.iss !== this.core.issuer() || !aud.includes(this.ctx.opts.clientId) || claims.nonce !== nonce || !fresh) {
      throw new KrtuworksError('invalid_response', 'The ID token is not for this sign-in.');
    }
  }
}
