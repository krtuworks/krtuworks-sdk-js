import { KrtuworksError } from '../errors.js';
import { ServerApi, assertSlug, succeeded, type ServerApiOptions } from './serverApi.js';

export interface ServerPlayersOptions extends ServerApiOptions {
  /** The app's slug (the path of its server calls). */
  slug: string;
}

/** What the platform says of a player of the app now: the kind of account, the ban in force and the studio's test-player mark. */
export interface PlayerFacts {
  accountType: 'REGISTERED' | 'GUEST';
  /** The player's sanction, null when there is none; `endsAt` is null for one without an end. */
  sanction: { reason: string; endsAt: string | null } | null;
  /** The studio marked the player a test player in this environment. */
  testPlayer: boolean;
}

export interface PlayerStanding extends PlayerFacts {
  /** `live` while the sign-in the token came from stands; `revoked` once it ended. */
  grant: 'live' | 'revoked';
}

/** One subject of `standings`: `found: false` when no player of the app has it. */
export type PlayerStandingEntry = ({ subject: string; found: true } & PlayerFacts) | { subject: string; found: false };

export interface LicenceAnswer {
  platform: string;
  /** The player may play as on the platform: their own licence, or a genuine copy on a genuine device where the platform has no licence. */
  licensed: boolean;
  /** Why not: `not_owned`, `family_shared`, `not_linked` (a licence); `app_not_genuine`, `not_from_store`, `device_not_genuine` (a device); null when licensed. */
  reason: string | null;
  /** What proved it: the platform's licence (`LICENCE`) or its device attestation (`DEVICE`). */
  proof: 'LICENCE' | 'DEVICE';
}

/** What the studio's server sends to have the player's platform proved: the platform and its proof from the player's `licenceProof()`. */
export interface LicenceInput {
  platform: string;
  proof: Record<string, unknown>;
}

function subjectPath(slug: string, subject: string): string {
  if (typeof subject !== 'string' || subject === '') throw new TypeError('players: the subject is not valid.');
  return `/v1/apps/${slug}/players/${encodeURIComponent(subject)}`;
}

function invalid(what: string): KrtuworksError {
  return new KrtuworksError('invalid_response', `The server's ${what} answer is not what the contract says.`);
}

/** A player's facts as the server answered them, or null when they are not the contract's. */
function factsOf(json: Record<string, unknown>): PlayerFacts | null {
  const sanction = json.sanction as { reason?: unknown; endsAt?: unknown } | null | undefined;
  if ((json.accountType !== 'REGISTERED' && json.accountType !== 'GUEST') || typeof json.testPlayer !== 'boolean') return null;
  return {
    accountType: json.accountType,
    sanction: sanction ? { reason: String(sanction.reason), endsAt: typeof sanction.endsAt === 'string' ? sanction.endsAt : null } : null,
    testPlayer: json.testPlayer,
  };
}

/** What the studio's server asks Krtuworks about a player it got a token for. */
export class ServerPlayers {
  private readonly api: ServerApi;

  constructor(private readonly options: ServerPlayersOptions) {
    assertSlug(options.slug, 'ServerPlayers');
    this.api = new ServerApi(options, 'ServerPlayers');
  }

  /**
   * Whether the player's sign-in (`grantId` from `verifyPlayerToken`) still stands, the kind of account and any sanction
   * (`GET /v1/apps/{slug}/players/{subject}/standing`). `player_not_found` (404) when no player of the app has this subject.
   */
  async standing(subject: string, grantId: string): Promise<PlayerStanding> {
    const path = `${subjectPath(this.options.slug, subject)}/standing?grant=${encodeURIComponent(grantId)}`;
    const json = succeeded(await this.api.call('GET', path));
    const facts = factsOf(json);
    if ((json.grant !== 'live' && json.grant !== 'revoked') || !facts) throw invalid('standing');
    return { grant: json.grant, ...facts };
  }

  /**
   * The facts of many players at once, in the order asked (`POST /v1/apps/{slug}/players/standings`): a lobby or a match. No sign-in is
   * checked (ask `standing` with the token's grant for that). A subject no player of the app has is `found: false`; a list longer than the
   * server takes is refused `invalid_request` (its message names the limit).
   */
  async standings(subjects: readonly string[]): Promise<PlayerStandingEntry[]> {
    if (!Array.isArray(subjects) || subjects.length === 0 || subjects.some((s) => typeof s !== 'string' || s === '')) throw new TypeError('players: the subjects are not valid.');
    const json = succeeded(await this.api.call('POST', `/v1/apps/${this.options.slug}/players/standings`, JSON.stringify({ subjects })));
    const players = json.players;
    if (!Array.isArray(players) || players.length !== subjects.length) throw invalid('standings');
    return players.map((p: Record<string, unknown>, i): PlayerStandingEntry => {
      if (p?.subject !== subjects[i] || typeof p.found !== 'boolean') throw invalid('standings');
      if (!p.found) return { subject: subjects[i]!, found: false };
      const facts = factsOf(p);
      if (!facts) throw invalid('standings');
      return { subject: subjects[i]!, found: true, ...facts };
    });
  }

  /**
   * Whether the player may play as on the platform, proved by the platform (`POST /v1/apps/{slug}/players/{subject}/licence`). Errors carry the
   * server's code: `platform_not_provable` (400, nothing proves a player on the platform), `licence_proof_refused` (422), `platform_unavailable` (503).
   */
  async licence(subject: string, input: LicenceInput): Promise<LicenceAnswer> {
    const body = JSON.stringify({ platform: input.platform, proof: input.proof });
    const json = succeeded(await this.api.call('POST', `${subjectPath(this.options.slug, subject)}/licence`, body));
    if (typeof json.platform !== 'string' || typeof json.licensed !== 'boolean' || (json.proof !== 'LICENCE' && json.proof !== 'DEVICE')) throw invalid('licence');
    return { platform: json.platform, licensed: json.licensed, reason: typeof json.reason === 'string' ? json.reason : null, proof: json.proof };
  }
}

/** The server-side player helper for one app. */
export function createServerPlayers(options: ServerPlayersOptions): ServerPlayers {
  return new ServerPlayers(options);
}
