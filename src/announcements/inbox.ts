import type { Api } from '../api.js';
import { isKrtuworksError } from '../errors.js';
import type { AnnouncementBadges } from './badges.js';
import type { AnnouncementCopies, Copy } from './copies.js';
import { MODULE_OFF, type AnnouncementModule } from './module.js';
import { buttonAt, inboxOf, list, num, text, timeOf, type Raw } from './parse.js';
import type { AnnouncementInbox, InboxAnnouncement } from './types.js';

export interface InboxDeps {
  platform: string;
  api: Api;
  copies: AnnouncementCopies;
  module: Pick<AnnouncementModule, 'ticket' | 'applies' | 'off'>;
  badges: Pick<AnnouncementBadges, 'set' | 'lower' | 'count'>;
  subject: () => string | null;
  session: () => string | null;
  locale: () => string | undefined;
  /** The announcements module as the kept config says (the last config this device read). */
  moduleInConfig: () => boolean;
  serverNow: () => number;
  stopped: () => boolean;
  /** A read answered `module_disabled`: the module is off for now. */
  moduleRefused: (owner: string) => void;
}

/** The "Announcements" section: its read, the copy kept for offline, and the announcements the player opened in it. */
export class InboxReader {
  private readonly views = new Map<string, { owner: string; impressionId: string; seenAt: number }>();

  constructor(private readonly d: InboxDeps) {}

  /**
   * The "Announcements" section: at most the inbox size, newest first, closed ones included. Revalidated with
   * the kept ETag. Without an answer the kept copy comes back `stale` (none of its buttons work), less what
   * passed its own end by now, and nothing once the copy is older than `offlineDays`.
   */
  async read(): Promise<AnnouncementInbox> {
    const owner = this.d.subject();
    if (!owner || this.d.stopped() || this.d.module.off) return { items: [], unreadCount: 0, stale: false };
    await this.d.copies.loadShared();
    const copy = await this.d.copies.loadCopy(owner);
    const session = this.d.session();
    const locale = this.d.locale();
    const ticket = this.d.module.ticket();
    const sentEtag = copy.inbox?.etag ?? null;
    const seq = await this.d.copies.nextSeq(owner);
    try {
      const answer = await this.d.api.player('/v1/me/announcements/inbox', {
        owner,
        query: { platform: this.d.platform, locale, session },
        headers: sentEtag ? { 'if-none-match': sentEtag } : {},
        accept: [304],
      });
      if (!this.d.module.applies(ticket, 'on') || this.d.subject() !== owner) return { items: [], unreadCount: this.d.badges.count, stale: false };
      if (answer.status === 304) return this.view(owner, await this.revalidate(owner, sentEtag, seq), false);
      const json = (answer.json ?? {}) as Raw;
      await this.d.copies.takeSettings(json);
      return this.view(owner, await this.take(owner, json, answer.headers.get('etag') ?? '', seq), false);
    } catch (err) {
      return this.failed(owner, ticket, err);
    }
  }

  /** The server confirmed the kept copy (304): only the copy this request named is confirmed, a newer answer may have replaced it meanwhile. */
  private async revalidate(owner: string, sentEtag: string | null, seq: number): Promise<Copy> {
    const now = this.d.serverNow();
    return this.d.copies.editCopy(owner, (c) => {
      if (c.inbox && c.inbox.etag === sentEtag && seq > (c.inboxSeq ?? 0)) {
        c.inbox.validatedAt = now;
        c.inboxSeq = seq;
      }
      return c;
    });
  }

  /** A fresh answer into the copy: a late older answer leaves the newer copy (no withdrawn item, no old badge comes back). */
  private async take(owner: string, json: Raw, etag: string, seq: number): Promise<Copy> {
    let badge = false;
    const kept = await this.d.copies.editCopy(owner, (c) => {
      if (seq > (c.inboxSeq ?? 0)) {
        c.inboxSeq = seq;
        c.inbox = { etag, items: list(json.items), validatedAt: this.d.serverNow() };
      }
      if (seq > (c.unreadSeq ?? 0)) {
        c.unreadSeq = seq;
        c.unreadCount = num(json.unreadCount);
        badge = true;
      }
      return c;
    });
    if (badge) this.d.badges.set(owner, kept.unreadCount);
    return kept;
  }

  private async failed(owner: string, ticket: ReturnType<AnnouncementModule['ticket']>, err: unknown): Promise<AnnouncementInbox> {
    if (isKrtuworksError(err, MODULE_OFF)) {
      if (this.d.module.applies(ticket, 'off')) this.d.moduleRefused(owner);
      return { items: [], unreadCount: 0, stale: false };
    }
    if (isKrtuworksError(err, 'context_changed') || this.d.subject() !== owner) return { items: [], unreadCount: this.d.badges.count, stale: false };
    return this.view(owner, await this.d.copies.loadCopy(owner), true);
  }

  private view(owner: string, copy: Copy, stale: boolean): AnnouncementInbox {
    if (this.d.module.off || (stale && !this.d.moduleInConfig())) return { items: [], unreadCount: 0, stale };
    const inbox = copy.inbox;
    const now = this.d.serverNow();
    const unreadCount = this.d.badges.count;
    if (!inbox) return { items: [], unreadCount, stale };
    if (stale && now - inbox.validatedAt > this.d.copies.current.offlineDays * 86_400_000) return { items: [], unreadCount, stale };
    const items = list(inbox.items)
      .map(inboxOf)
      .filter((i): i is InboxAnnouncement => i !== null)
      .filter((i) => !stale || (timeOf(i.inboxUntil) ?? Infinity) > now)
      .map((i) => (stale ? { ...i, button: buttonAt(i, now) } : i));
    this.d.copies.remember(owner, items);
    return { items, unreadCount, stale };
  }

  // ── What the player did ────────────────────────────────────────────────────

  /** The player opened an announcement of the section: it is read here at once. */
  async noteViewed(owner: string, id: string, impressionId: string, seenAt: number): Promise<void> {
    this.views.set(id, { owner, impressionId, seenAt });
    await this.readHere(owner, [id]);
  }

  viewOf(owner: string, id: string): { impressionId: string; seenAt: number } | null {
    const view = this.views.get(id);
    return view && view.owner === owner ? { impressionId: view.impressionId, seenAt: view.seenAt } : null;
  }

  /** Read and closed on this device at once (the badge too), before the server's word. */
  async readHere(owner: string, ids: readonly string[]): Promise<void> {
    const unread = await this.d.copies.editCopy(owner, (copy) => {
      let dropped = 0;
      for (const raw of copy.inbox?.items ?? []) {
        if (!ids.includes(text(raw.id))) continue;
        if (raw.read !== true) dropped += 1;
        raw.read = true;
        raw.closed = true;
      }
      copy.unreadCount = Math.max(0, copy.unreadCount - dropped);
      return dropped ? copy.unreadCount : null;
    });
    if (unread !== null) this.d.badges.lower(owner, unread);
  }
}
