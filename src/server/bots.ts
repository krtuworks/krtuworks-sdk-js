import { KrtuworksError } from '../errors.js';
import { uuidV7 } from '../ids.js';
import { ServerApi, assertSlug, succeeded, type ServerApiOptions } from './serverApi.js';

export interface ServerBotsOptions extends ServerApiOptions {
  /** The app's slug (the path of its server calls). */
  slug: string;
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

export class ServerBots {
  private readonly api: ServerApi;

  constructor(private readonly options: ServerBotsOptions) {
    assertSlug(options.slug, 'ServerBots');
    this.api = new ServerApi(options, 'ServerBots');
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
      const json = succeeded(await this.api.call('POST', `/v1/apps/${this.options.slug}/bots/draw`, body));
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
}

/** The server-side bot pool helper for one app. */
export function createServerBots(options: ServerBotsOptions): ServerBots {
  return new ServerBots(options);
}
