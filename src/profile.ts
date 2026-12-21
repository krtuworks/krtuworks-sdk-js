import type { Api } from './api.js';

export interface PlayerCard {
  fields: Record<string, string | number | boolean>;
  updatedAt: string | null;
}

/** The player's card in this app: named fields the app keeps for them. */
export class Profile {
  constructor(private readonly d: { api: Api; platform: string; build: string }) {}

  async get(): Promise<PlayerCard> {
    const answer = await this.d.api.player('/v1/me/profile');
    return cardOf(answer.json);
  }

  /** Writes the named fields of the player's card (null clears one). */
  async update(fields: Record<string, string | number | boolean | null>): Promise<PlayerCard> {
    const answer = await this.d.api.player('/v1/me/profile', { method: 'PUT', json: { fields, platform: this.d.platform, build: this.d.build } });
    return cardOf(answer.json);
  }
}

function cardOf(json: Record<string, unknown> | null): PlayerCard {
  return { fields: (json?.fields as Record<string, string | number | boolean>) ?? {}, updatedAt: (json?.updatedAt as string | null) ?? null };
}
