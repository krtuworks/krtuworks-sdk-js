import type { Clock } from '../clock.js';
import type { ResolvedOptions } from '../config.js';
import { KrtuworksError } from '../errors.js';
import type { Identity } from '../identity.js';
import { callAsOwner, contextChanged } from '../ownerCall.js';
import { errorOf, form, send } from '../transport.js';

/** A cached token is dropped this long before it ends, so a studio server never gets one about to expire. */
const EARLY_MS = 30_000;

interface Cached {
  value: string;
  until: number;
}

/**
 * The narrow tokens a player's own game sends to the studio's server: one per player, cached until shortly before
 * it ends, asked once at a time. A token is only ever handed to the player it was made for, and what a player
 * change could have left behind is dropped.
 */
export class NarrowTokens {
  private readonly cache = new Map<string, Cached>();
  private readonly flights = new Map<string, Promise<string>>();

  constructor(
    private readonly opts: ResolvedOptions,
    private readonly identity: Identity,
    private readonly fetchFn: typeof fetch,
    private readonly clock: Clock,
  ) {
    identity.onChange((change) => {
      if (change.type !== 'merging') this.cache.clear();
    });
    identity.onDeleted((subject) => this.drop(subject));
  }

  /** The studio server refused the token of `owner` (or it is not trusted any more): the next call asks for a new one. */
  drop(owner: string): void {
    this.cache.delete(owner);
  }

  /** The narrow token of `owner`, who must be the player now. */
  async forOwner(owner: string): Promise<string> {
    const cached = this.cache.get(owner);
    if (cached && cached.until > this.clock.serverNow()) {
      if (this.identity.player?.subject !== owner) throw contextChanged();
      return cached.value;
    }
    let flight = this.flights.get(owner);
    if (!flight) {
      flight = this.fetchFor(owner).finally(() => this.flights.delete(owner));
      this.flights.set(owner, flight);
    }
    return flight;
  }

  private async fetchFor(owner: string): Promise<string> {
    const generation = this.identity.generation;
    const answer = await callAsOwner(this.identity, owner, (subjectToken) => {
      const { body, headers } = form({ client_id: this.opts.clientId, subject_token: subjectToken });
      return send(this.fetchFn, this.clock, `${this.opts.idOrigin}/v1/server-token`, { method: 'POST', headers, body });
    });
    // A token made while the player changed is never cached or handed out.
    if (this.identity.generation !== generation) throw contextChanged();
    if (answer.status !== 200) throw errorOf(answer);
    const value = answer.json?.access_token;
    const seconds = answer.json?.expires_in;
    if (typeof value !== 'string' || value === '' || typeof seconds !== 'number' || !(seconds > 0)) {
      throw new KrtuworksError('invalid_response', 'The server-token answer carries no token or lifetime.', answer.status);
    }
    this.cache.set(owner, { value, until: this.clock.serverNow() + seconds * 1000 - EARLY_MS });
    return value;
  }
}
