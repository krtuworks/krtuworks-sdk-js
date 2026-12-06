/**
 * Server-side helpers, for a game's own server (Node). This entry is not part of the browser or player package: it is
 * reached only as `@krtuworks/sdk/server`, which no browser bundle can resolve, and it needs the app's server credential.
 */
import { Clock } from '../clock.js';
import { DEV_ORIGIN, DEV_RESOURCE, ID_ORIGIN } from '../config.js';
import { KrtuworksError } from '../errors.js';
import { uuidV7 } from '../ids.js';
import { errorOf, form, send, type Answer } from '../transport.js';

/** The app's server credential: a client id and its secret, from the owner or the partner console. */
export interface ServerCredential {
  clientId: string;
  clientSecret: string;
}

export interface ServerBotsOptions {
  /** The app's slug (the path of its server calls). */
  slug: string;
  /** Defaults to `KRTU_SERVER_CLIENT_ID` and `KRTU_SERVER_CLIENT_SECRET` from the environment; an explicit value wins. */
  credential?: ServerCredential;
  /** For tests and proxies; the Krtuworks servers by default. */
  fetch?: typeof fetch;
  idOrigin?: string;
  devOrigin?: string;
}

export interface PoolBot {
  /** The id your app knows the bot by, the same for every draw. */
  subject: string;
  username: string;
  /** The bot picture's address, null when it has none. */
  picture: string | null;
  /** ISO 3166-1 alpha-2. */
  country: string;
  joinedOn: string;
}

export interface BotDrawInput {
  /** 1 to 100. */
  count: number;
  /** Subjects not to draw (at most 500); two draws can return the same bot. */
  exclude?: readonly string[];
  /** A UUIDv7 made for this draw. Leave it out for a fresh draw; repeat the one a failed call carried to repeat that draw. */
  drawId?: string;
}

export interface BotDrawResult {
  /** The draw this answer belongs to: send it again to get the same bots. */
  drawId: string;
  /** Shorter than `requested`, or empty, when the pool could not give them all. */
  bots: PoolBot[];
  requested: number;
  /** How many bots the pool could give now. */
  available: number;
}

/**
 * Every failure of a draw. `drawId` is the draw it was for: after a network error or a 503 the answer may have been lost,
 * so repeat with `drawId: error.drawId` (the same bots come back); after `draw_id_expired` start a new draw.
 */
export class BotDrawError extends KrtuworksError {
  readonly drawId: string;

  constructor(drawId: string, source: KrtuworksError) {
    super(source.code, source.message, source.status, source.retryAfter, source.details, source);
    this.name = 'BotDrawError';
    this.drawId = drawId;
    this.authLayer = source.authLayer;
  }
}

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;

export class ServerBots {
  private readonly clock = new Clock();
  private token: { value: string; until: number } | null = null;
  private readonly credential: ServerCredential;
  private readonly fetchFn: typeof fetch;

  constructor(private readonly options: ServerBotsOptions) {
    if (!SLUG.test(options.slug)) throw new TypeError('ServerBots: the app slug is not valid.');
    const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
    const clientId = options.credential?.clientId ?? env.KRTU_SERVER_CLIENT_ID;
    const clientSecret = options.credential?.clientSecret ?? env.KRTU_SERVER_CLIENT_SECRET;
    if (!clientId || !clientSecret) throw new TypeError('ServerBots: no server credential (pass `credential` or set KRTU_SERVER_CLIENT_ID and KRTU_SERVER_CLIENT_SECRET).');
    this.credential = { clientId, clientSecret };
    this.fetchFn = options.fetch ?? fetch;
  }

  /**
   * Draws bots from the pool (`POST /v1/apps/{slug}/bots/draw`). It never repeats a draw by itself: a caller that gets
   * a network error or a 503 repeats the call with `drawId: error.drawId`. Errors carry the server's code:
   * `bot_pool_not_enabled` (403, the pool is not on for this account), `draw_id_reused` and `draw_id_expired` (409).
   */
  async draw(input: BotDrawInput): Promise<BotDrawResult> {
    const drawId = input.drawId ?? uuidV7();
    if (!Number.isInteger(input.count) || input.count < 1 || input.count > 100) throw new TypeError('draw: count is 1 to 100.');
    if ((input.exclude?.length ?? 0) > 500) throw new TypeError('draw: at most 500 excluded subjects.');
    if (!UUID_V7.test(drawId)) throw new TypeError('draw: drawId is not a UUIDv7.');
    try {
      const body = JSON.stringify({ drawId, count: input.count, ...(input.exclude?.length ? { exclude: [...input.exclude] } : {}) });
      let answer = await this.post(`/v1/apps/${this.options.slug}/bots/draw`, body, false);
      if (answer.status === 401) answer = await this.post(`/v1/apps/${this.options.slug}/bots/draw`, body, true);
      if (answer.status < 200 || answer.status >= 300) throw errorOf(answer);
      const json = answer.json ?? {};
      return {
        drawId,
        bots: (Array.isArray(json.bots) ? json.bots : []).map((b: Record<string, unknown>) => ({
          subject: String(b.subject),
          username: String(b.username),
          picture: typeof b.picture === 'string' ? b.picture : null,
          country: String(b.country),
          joinedOn: String(b.joinedOn),
        })),
        requested: Number(json.requested ?? input.count),
        available: Number(json.available ?? 0),
      };
    } catch (err) {
      throw err instanceof KrtuworksError ? new BotDrawError(drawId, err) : err;
    }
  }

  private async post(path: string, body: string, fresh: boolean): Promise<Answer> {
    const token = await this.accessToken(fresh);
    return send(this.fetchFn, this.clock, `${this.options.devOrigin ?? DEV_ORIGIN}${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body,
    });
  }

  /** The server token (ten minutes), asked for again a minute before it ends or when the server refused it. */
  private async accessToken(fresh: boolean): Promise<string> {
    if (!fresh && this.token && this.token.until > Date.now() + 60_000) return this.token.value;
    const basic = btoa(`${encodeURIComponent(this.credential.clientId)}:${encodeURIComponent(this.credential.clientSecret)}`);
    const { body, headers } = form({ grant_type: 'client_credentials', resource: DEV_RESOURCE, scope: 'app:server' });
    const answer = await send(this.fetchFn, this.clock, `${this.options.idOrigin ?? ID_ORIGIN}/oidc/token`, {
      method: 'POST',
      headers: { ...headers, authorization: `Basic ${basic}` },
      body,
    });
    const value = answer.json?.access_token;
    if (answer.status !== 200 || typeof value !== 'string') throw errorOf(answer);
    const seconds = typeof answer.json?.expires_in === 'number' ? answer.json.expires_in : 600;
    this.token = { value, until: Date.now() + seconds * 1000 };
    return value;
  }
}

/** The server-side bot pool helper for one app. */
export function createServerBots(options: ServerBotsOptions): ServerBots {
  return new ServerBots(options);
}
