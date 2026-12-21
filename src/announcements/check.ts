import type { Api } from '../api.js';
import { KrtuworksError, isKrtuworksError } from '../errors.js';
import type { AnnouncementCopies } from './copies.js';
import { MODULE_OFF, type AnnouncementModule } from './module.js';
import { announcementOf, list, text, type Raw } from './parse.js';
import type { AnnouncementCheck, AnnouncementState, AnnouncementSurface } from './types.js';

export interface CheckDeps {
  platform: string;
  api: Api;
  copies: AnnouncementCopies;
  module: Pick<AnnouncementModule, 'ticket' | 'applies' | 'off'>;
  subject: () => string | null;
  session: () => string | null;
  locale: () => string | undefined;
  /** A read answered `module_disabled`: the module is off for now. */
  moduleRefused: (owner: string) => void;
}

/** Asks the server about announcements on screen, by id. */
export class AnnouncementChecks {
  private maxItems = Number.POSITIVE_INFINITY;

  constructor(private readonly d: CheckDeps) {}

  /**
   * Asks the server about announcements on screen, by id, each on its own surface's rule (a list read is no
   * proof of a withdrawal). Sent in pieces the server allows (`too_many_items` splits the rest in the same call).
   * Null when no answer came within `timeoutMs` for some of them: those are missing from the result.
   */
  async check(items: ReadonlyArray<{ id: string; surface: AnnouncementSurface }>, options: { timeoutMs?: number } = {}): Promise<AnnouncementCheck[]> {
    const owner = this.d.subject();
    if (!owner) throw new KrtuworksError('signed_out', 'No player is signed in.');
    const asked: Array<{ id: string; ticket: string; surface: AnnouncementSurface }> = [];
    for (const item of items) {
      const ticket = await this.d.copies.ticketOf(owner, item.id);
      if (ticket) asked.push({ id: item.id, ticket, surface: item.surface });
    }
    return this.checkTickets(owner, asked, options.timeoutMs ?? null, () => undefined);
  }

  /**
   * `check` for items with their tickets, within `budgetMs` from now (null: no budget). Each piece's results are
   * given to `take` as they come; what was not answered within the budget is left out of the result.
   */
  async checkTickets(
    owner: string,
    items: ReadonlyArray<{ id: string; ticket: string; surface: AnnouncementSurface }>,
    budgetMs: number | null,
    take: (results: AnnouncementCheck[]) => void,
  ): Promise<AnnouncementCheck[]> {
    const deadline = budgetMs === null ? null : Date.now() + budgetMs;
    const out: AnnouncementCheck[] = [];
    let rest = [...items];
    const ticket = this.d.module.ticket();
    while (rest.length) {
      if (this.d.module.off) break;
      const left = deadline === null ? undefined : deadline - Date.now();
      if (left !== undefined && left <= 0) break;
      const piece = rest.slice(0, Number.isFinite(this.maxItems) ? this.maxItems : rest.length);
      const answer = await this.ask(owner, piece, left, ticket);
      if (answer === 'smaller') continue;
      if (answer === null) break;
      const results = this.resultsOf(owner, answer);
      out.push(...results);
      take(results);
      rest = rest.slice(piece.length);
    }
    return out;
  }

  /** One piece's answer; `smaller` when the server's limit fell (the rest goes in smaller pieces), null when none came. */
  private async ask(
    owner: string,
    piece: ReadonlyArray<{ id: string; ticket: string; surface: AnnouncementSurface }>,
    timeoutMs: number | undefined,
    ticket: ReturnType<AnnouncementModule['ticket']>,
  ): Promise<Raw | 'smaller' | null> {
    const locale = this.d.locale();
    const session = this.d.session();
    let json: Raw;
    try {
      const answer = await this.d.api.player('/v1/me/announcements/check', {
        method: 'POST',
        owner,
        timeoutMs,
        json: { platform: this.d.platform, ...(locale ? { locale } : {}), ...(session ? { session } : {}), items: piece },
      });
      json = (answer.json ?? {}) as Raw;
    } catch (err) {
      if (isKrtuworksError(err, 'too_many_items') && typeof err.details.maxItems === 'number' && err.details.maxItems >= 1) {
        this.maxItems = Math.floor(err.details.maxItems);
        return 'smaller';
      }
      if (isKrtuworksError(err, MODULE_OFF) && this.d.module.applies(ticket, 'off')) this.d.moduleRefused(owner);
      return null;
    }
    if (!this.d.module.applies(ticket, 'on')) return null;
    await this.d.copies.takeSettings(json);
    return json;
  }

  private resultsOf(owner: string, json: Raw): AnnouncementCheck[] {
    const results: AnnouncementCheck[] = list(json.items).map((r) => {
      const state = text(r.state) as AnnouncementState;
      const item = r.item && typeof r.item === 'object' ? announcementOf(r.item as Raw) : null;
      return { id: text(r.id), surface: (r.surface === 'inbox' ? 'inbox' : 'popup') as AnnouncementSurface, state, item: state === 'visible' ? item : null };
    });
    this.d.copies.remember(owner, results.flatMap((r) => (r.item ? [r.item] : [])));
    return results;
  }
}
