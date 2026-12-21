import type { Api } from '../api.js';
import { isKrtuworksError } from '../errors.js';
import { uuidV4 } from '../ids.js';
import type { AnnouncementBadges } from './badges.js';
import type { AnnouncementCopies } from './copies.js';
import type { AnnouncementEvents } from './events.js';
import { MODULE_OFF, type AnnouncementModule } from './module.js';
import { announcementOf, list, num, text, textOrNull, type Raw } from './parse.js';
import { LAUNCH_READ_MS, within } from './timing.js';
import type { AnnouncementItem, AnnouncementPopup } from './types.js';

/** The longest repeat time an announcement can have: an older record entry can no longer hold a page back. */
const RECORD_KEEP_SECONDS = 720 * 3600;

export interface WindowDeps {
  platform: string;
  api: Api;
  copies: AnnouncementCopies;
  module: Pick<AnnouncementModule, 'ticket' | 'applies' | 'off'>;
  badges: Pick<AnnouncementBadges, 'set'>;
  events: Pick<AnnouncementEvents, 'entries' | 'enqueue'>;
  subject: () => string | null;
  session: () => string | null;
  locale: () => string | undefined;
  /** A gate screen is up (update required, maintenance, the build switched off, a first launch offline): no window. */
  gateClosed: () => boolean;
  stopped: () => boolean;
  /** The badge as it reads now. */
  unreadCount: () => number;
  /** A read answered `module_disabled`: the module is off for now. */
  moduleRefused: (owner: string) => void;
  /** A player arrives: makes the launch read when the start did not. */
  arrive: (owner: string) => Promise<void>;
}

interface LaunchRead {
  owner: string;
  sentAt: number;
  arrivedAt: number | null;
  answer: Promise<AnnouncementPopup | null>;
  used: boolean;
}

interface PopupApplied {
  pages: Raw[];
  more: boolean;
  unreadCount: number;
  badge: boolean;
  newest: boolean;
}

/**
 * The window of a cold launch: the launch's own read, the pages that were offered in this launch (none comes
 * twice in one launch) and what the player looked at in the open window.
 */
export class PopupWindow {
  private launch: LaunchRead | null = null;
  private launchDone = false;
  /** Per player: the announcements that were pages in this launch. */
  private readonly launchOffered = new Map<string, Set<string>>();
  private window: { owner: string; seen: Map<string, { impressionId: string; seenAt: number }> } | null = null;

  constructor(private readonly d: WindowDeps) {}

  get launched(): boolean {
    return this.launchDone;
  }

  /** The launch's read (the window's pages), sent beside the rest of the start; nothing waits for it. */
  beginLaunch(owner: string): void {
    this.launchDone = true;
    const read: LaunchRead = { owner, sentAt: Date.now(), arrivedAt: null, answer: Promise.resolve(null), used: false };
    read.answer = this.read(owner).finally(() => {
      read.arrivedAt = Date.now();
    });
    this.launch = read;
  }

  /** Another player plays, or nobody: the open window is theirs no more. */
  reset(): void {
    this.window = null;
  }

  /**
   * The window's pages for now, in order; none means no window. The first call of the launch takes the launch's
   * own read if it came within 3 seconds (it is waited for up to then): a later answer opens nothing at the main
   * menu. Every later call is a new read (a natural pause: back to the main menu), with only announcements that
   * were not a page yet in this launch. Empty while a gate screen is up, offline (the window never comes from
   * the copy), with the module off, and for an announcement whose close waits to be sent.
   */
  async popup(): Promise<AnnouncementPopup> {
    const owner = this.d.subject();
    const none = (): AnnouncementPopup => ({ pages: [], more: false, unreadCount: this.d.unreadCount() });
    if (!owner || this.d.stopped() || this.d.gateClosed() || this.d.module.off) return none();
    // Asked before the start reached it: this call makes the launch read.
    if (!this.launchDone) await this.d.arrive(owner);
    const answer = await this.answerFor(owner);
    if (!answer || this.d.gateClosed() || this.d.subject() !== owner || this.d.module.off) return none();
    const shown = this.launchOffered.get(owner) ?? new Set<string>();
    const closing = new Set((await this.d.events.entries(owner)).filter((e) => e.type === 'close' || e.type === 'click').map((e) => e.id));
    const pages = answer.pages.filter((p) => !shown.has(p.id) && !closing.has(p.id));
    return { pages, more: answer.more, unreadCount: this.d.unreadCount() };
  }

  /** The launch's read if this is the first call and it came in time, else a new read. */
  private async answerFor(owner: string): Promise<AnnouncementPopup | null> {
    const launch = this.launch;
    if (!launch || launch.owner !== owner || launch.used) return this.read(owner);
    launch.used = true;
    // It came late, before this call: held answers are not kept; the pause reads again.
    if (launch.arrivedAt !== null && launch.arrivedAt - launch.sentAt > LAUNCH_READ_MS) return this.read(owner);
    const answer = await within(launch.answer, launch.sentAt + LAUNCH_READ_MS - Date.now());
    return launch.arrivedAt === null || launch.arrivedAt - launch.sentAt > LAUNCH_READ_MS ? null : answer;
  }

  /** The server's popup read for `owner`, its copy updated; null without an answer (offline, unavailable, the module off). */
  private async read(owner: string): Promise<AnnouncementPopup | null> {
    if (this.d.module.off) return null;
    await this.d.copies.loadShared();
    const copy = await this.d.copies.loadCopy(owner);
    const body = this.bodyOf(copy);
    const ticket = this.d.module.ticket();
    const seq = await this.d.copies.nextSeq(owner);
    let json: Raw;
    try {
      const answer = await this.d.api.player('/v1/me/announcements/popup', { method: 'POST', owner, json: body });
      json = (answer.json ?? {}) as Raw;
    } catch (err) {
      if (isKrtuworksError(err, MODULE_OFF) && this.d.module.applies(ticket, 'off')) this.d.moduleRefused(owner);
      return null;
    }
    if (!this.d.module.applies(ticket, 'on')) return null;
    await this.d.copies.takeSettings(json);
    const result = await this.d.copies.editCopy(owner, (kept) => this.apply(kept, json, seq));
    if (!result) return null;
    if (result.badge) this.d.badges.set(owner, result.unreadCount);
    // A read that started before the copy's newest one gives the caller nothing: its pages may have been withdrawn since.
    if (result.newest === false) return null;
    const pages = result.pages.map(announcementOf).filter((p): p is AnnouncementItem => p !== null);
    this.d.copies.remember(owner, pages);
    return { pages, more: result.more, unreadCount: result.unreadCount };
  }

  private bodyOf(copy: Awaited<ReturnType<AnnouncementCopies['loadCopy']>>): Raw {
    const now = this.d.copies.nowSeconds();
    // The whole record goes, newest first: only past recentMax (a broken or very long offline record) is it cut.
    const recent = Object.entries(copy.offered)
      .filter(([, at]) => at > now - RECORD_KEEP_SECONDS)
      .map(([id, at]) => ({ id, at }))
      .sort((a, b) => b.at - a.at)
      .slice(0, this.d.copies.current.recentMax);
    const session = this.d.session();
    const locale = this.d.locale();
    return {
      platform: this.d.platform,
      ...(locale ? { locale } : {}),
      ...(session ? { session } : {}),
      ...(copy.popup?.revision ? { knownRevision: copy.popup.revision } : {}),
      recent,
    };
  }

  /** Puts a read's answer in the kept copy, newest request first; null when the answer says nothing changed and the copy no longer matches. */
  private apply(kept: Awaited<ReturnType<AnnouncementCopies['loadCopy']>>, json: Raw, seq: number): PopupApplied | null {
    if (json.unchanged === true) {
      if (!kept.popup || kept.popup.revision !== json.revision) return null;
      return { pages: kept.popup.pages, more: kept.popup.more, unreadCount: kept.unreadCount, badge: true, newest: true };
    }
    let badge = false;
    const pages = list(json.pages);
    const newest = seq > (kept.popupSeq ?? 0);
    if (newest) {
      kept.popupSeq = seq;
      kept.popup = { revision: text(json.revision), pages, more: json.more === true };
      kept.nextChangeAt = textOrNull(json.nextChangeAt);
    }
    if (seq > (kept.unreadSeq ?? 0)) {
      kept.unreadSeq = seq;
      kept.unreadCount = num(json.unreadCount);
      badge = true;
    }
    // Only the ids the server says ended for good leave the record; an end this device knew may have been moved.
    const ignored = Array.isArray(json.recentIgnored) ? json.recentIgnored.filter((id): id is string => typeof id === 'string') : [];
    for (const id of ignored) delete kept.offered[id];
    for (const [id, at] of Object.entries(kept.offered)) if (at <= this.d.copies.nowSeconds() - RECORD_KEEP_SECONDS) delete kept.offered[id];
    return { pages, more: json.more === true, unreadCount: kept.unreadCount, badge, newest };
  }

  // ── What the player did ────────────────────────────────────────────────────

  /**
   * The window opened with these pages: each enters this device's record (it is no page again here within its
   * repeat time) and an `offered` event is queued. A page is not seen by being offered.
   */
  async markOffered(owner: string, ids: readonly string[]): Promise<void> {
    const now = this.d.copies.nowSeconds();
    let shown = this.launchOffered.get(owner);
    if (!shown) this.launchOffered.set(owner, (shown = new Set()));
    for (const id of ids) shown.add(id);
    this.window = { owner, seen: new Map() };
    await this.d.copies.editCopy(owner, (copy) => {
      for (const id of ids) copy.offered[id] = now;
    });
    for (const id of ids) await this.d.events.enqueue(owner, id, 'offered', 'popup', uuidV4(), now, null);
  }

  /** The player looked at a page: false when this window already counted it. */
  noteSeen(owner: string, id: string, impressionId: string, seenAt: number): boolean {
    if (!this.window || this.window.owner !== owner) this.window = { owner, seen: new Map() };
    if (this.window.seen.has(id)) return false;
    this.window.seen.set(id, { impressionId, seenAt });
    return true;
  }

  viewOf(owner: string, id: string): { impressionId: string; seenAt: number } | null {
    return this.window?.owner === owner ? (this.window.seen.get(id) ?? null) : null;
  }

  /** The window closed. */
  end(): void {
    this.window = null;
  }
}
