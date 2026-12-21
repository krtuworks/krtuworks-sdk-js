import type { Api } from './api.js';
import type { SortOrder, UploadMethod } from './progress.js';

export type LeaderboardDisplay = 'NUMERIC' | 'TIME_SECONDS' | 'TIME_MILLISECONDS';

/** One of the app's leaderboards with the player's own score and rank (`rank`, `score`, `details` are null while the player is not on it). */
export interface LeaderboardView {
  key: string;
  name: string;
  description: string | null;
  sortOrder: SortOrder;
  display: LeaderboardDisplay;
  /** Present when the server tells it: the SDK folds waiting scores only for a board whose method it knows. */
  uploadMethod?: UploadMethod;
  importFromPlatform: boolean;
  /** The board on each platform (Steam's leaderboard name). */
  platformIds: Record<string, string>;
  score: number | null;
  /** Base64 of the bytes submitted with the score. */
  details: string | null;
  /** Competition rank: equal scores share one. */
  rank: number | null;
  /** Rows on the board. */
  entries: number;
  /** Present on a board that starts over: how often, the season track, the all-time board every score also goes to, and the period it is in now (null between two seasons). */
  reset?: LeaderboardReset;
}

export interface LeaderboardReset {
  kind: 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'SEASON';
  track: string | null;
  allTimeKey: string;
  period: string | null;
}

export interface LeaderboardsView {
  locale: string | null;
  leaderboards: LeaderboardView[];
}

export interface LeaderboardEntry {
  rank: number;
  /** The id the app knows the player by (pairwise). */
  subject: string | null;
  /** The player's Krtuworks username; null when there is none or it could not be read (show "Player"). */
  name: string | null;
  score: number;
  /** Base64 of the bytes submitted with the score. */
  details: string | null;
  updatedAt: string;
  /** The row is the signed-in player's. */
  you: boolean;
  /** Only in a finished period: the player's account was deleted. Show "Deleted player"; `name` and `subject` are null. */
  deleted?: boolean;
}

export interface LeaderboardEntriesView {
  key: string;
  scope: 'global' | 'around';
  sortOrder: SortOrder;
  display: LeaderboardDisplay;
  total: number;
  entries: LeaderboardEntry[];
  /** Present on a board that starts over: how often, and the all-time board. */
  resetKind?: 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'SEASON';
  allTimeKey?: string | null;
  /** The period the rows belong to (null between two seasons). Present on a board that starts over. */
  period?: string | null;
  /** Only for a finished period: when it started and ended, and how many rows the board held (the first 1000 are kept). */
  startsAt?: string;
  endsAt?: string;
  periodEntries?: number;
}

export interface LeaderboardPeriod {
  /** The key to pass as `period`: `2026-12-07`, `2026-W50`, `2026-12` or a season's key. */
  period: string;
  startsAt: string;
  endsAt: string;
  /** Rows the board held when the period ended. */
  entries: number;
  /** Rows kept (the first 1000). */
  archived: number;
}

export interface LeaderboardPeriodsView {
  key: string;
  resetKind: 'NONE' | 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'SEASON';
  allTimeKey: string | null;
  /** The period the board is in now; null between two seasons. */
  current: string | null;
  /** Finished periods, the latest first. */
  total: number;
  periods: LeaderboardPeriod[];
}

export interface LeaderboardEntriesOptions {
  /** A finished period of a board that starts over (from `getLeaderboardPeriods`); the current one when left out. */
  period?: string;
  /** `global` reads from `offset`; `around` centres the window on the player (default `global`). */
  scope?: 'global' | 'around';
  /** 1-100 (server default 25). */
  limit?: number;
  /** Global scope only. */
  offset?: number;
}

/** What the leaderboard reads need from the rest of the SDK. */
export interface LeaderboardsDeps {
  api: Api;
  /** The language the SDK was set to (names come in it where the app has them). */
  locale: string | null;
  /** The boards a read named: the queue learns how each takes a score. */
  learnBoards: (boards: LeaderboardView[]) => Promise<void>;
}

/** The app's leaderboards: the player's own score and rank, the rows of a board and its finished periods. */
export class Leaderboards {
  constructor(private readonly d: LeaderboardsDeps) {}

  /** The app's leaderboards with the player's own score and rank (names in the SDK's locale where the app has them). */
  async list(options: { locale?: string } = {}): Promise<LeaderboardsView> {
    const answer = await this.d.api.player('/v1/me/leaderboards', { query: { locale: options.locale ?? this.d.locale } });
    const view = answer.json as unknown as LeaderboardsView;
    await this.d.learnBoards(view.leaderboards ?? []);
    return view;
  }

  /** A leaderboard's rows in its order: from `offset`, or the window around the player. */
  async entries(key: string, options: LeaderboardEntriesOptions = {}): Promise<LeaderboardEntriesView> {
    const answer = await this.d.api.player(`/v1/leaderboards/${encodeURIComponent(key)}/entries`, {
      query: { scope: options.scope, limit: options.limit, offset: options.offset, period: options.period },
    });
    return answer.json as unknown as LeaderboardEntriesView;
  }

  /** The finished periods of a board that starts over (a board that never does has none), the latest first. */
  async periods(key: string, options: { limit?: number; offset?: number } = {}): Promise<LeaderboardPeriodsView> {
    const answer = await this.d.api.player(`/v1/leaderboards/${encodeURIComponent(key)}/periods`, { query: { limit: options.limit, offset: options.offset } });
    return answer.json as unknown as LeaderboardPeriodsView;
  }
}
