import { Clock } from '../clock.js';
import type { Identity } from '../identity.js';
import { callOwner, contextChanged } from '../ownerCall.js';
import { send, type Answer } from '../transport.js';
import type { NarrowTokens } from './narrowTokens.js';
import { studioTarget } from './target.js';

export interface StudioCall {
  method?: string;
  headers?: Record<string, string>;
  json?: unknown;
  body?: BodyInit;
  /** The player the call is for. Default: whoever plays when the call starts. With any other player the call is not sent. */
  owner?: string;
  /** How long the request may take, answer included. */
  timeoutMs?: number;
}

/** Calls to the studio's own server, each with the narrow token of the player it is for. */
export class StudioCalls {
  constructor(
    private readonly identity: Identity,
    private readonly tokens: NarrowTokens,
    private readonly fetchFn: typeof fetch,
  ) {}

  /** The studio server's own clock: its Date header never moves the clock the SDK keeps of Krtuworks' servers. */
  private readonly studioClock = new Clock();

  /**
   * The studio server's answer, whatever its status (the game reads it). An answer that arrives after the player changed is
   * dropped (`context_changed`). A 401 from the studio makes the next call ask for a new token; it is not repeated by itself, the
   * studio's endpoint may not be safe to repeat.
   */
  async request(url: string, call: StudioCall = {}): Promise<Answer> {
    const target = studioTarget(url);
    const generation = this.identity.generation;
    const owner = callOwner(this.identity, call.owner);
    const token = await this.tokens.forOwner(owner);
    const headers = new Headers(call.headers);
    headers.set('authorization', `Bearer ${token}`);
    let body: BodyInit | undefined = call.body;
    if (call.json !== undefined) {
      headers.set('content-type', 'application/json');
      body = JSON.stringify(call.json);
    }
    const answer = await send(this.fetchFn, this.studioClock, target, { method: call.method ?? 'GET', headers: Object.fromEntries(headers), body, timeoutMs: call.timeoutMs });
    if (answer.status === 401) this.tokens.drop(owner);
    if (this.identity.generation !== generation) throw contextChanged();
    return answer;
  }
}
