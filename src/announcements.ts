import type { Api } from './api.js';
import type { Clock } from './clock.js';
import type { ResolvedOptions } from './config.js';
import { KrtuworksError } from './errors.js';
import { uuidV4 } from './ids.js';
import type { KrtuStore } from './store.js';
import { AnnouncementBadges } from './announcements/badges.js';
import { AnnouncementChecks } from './announcements/check.js';
import { AnnouncementCopies } from './announcements/copies.js';
import { AnnouncementEvents } from './announcements/events.js';
import { InboxReader } from './announcements/inbox.js';
import { AnnouncementModule } from './announcements/module.js';
import { localeOf, text } from './announcements/parse.js';
import { AnnouncementScreen } from './announcements/screen.js';
import { PopupWindow } from './announcements/window.js';
import type {
  AnnouncementCheck,
  AnnouncementInbox,
  AnnouncementItem,
  AnnouncementPopup,
  AnnouncementSettings,
  AnnouncementSurface,
  AnnouncementsFlushResult,
} from './announcements/types.js';
import { allOf } from './playerData.js';

export * from './announcements/types.js';
export { announcementOf, buttonAt } from './announcements/parse.js';
export { droppable, QUEUE_MAX } from './announcements/events.js';
export { LAUNCH_READ_MS, PRESS_CHECK_MS, DEFERRED_WAIT_MS } from './announcements/timing.js';
export { AnnouncementScreen } from './announcements/screen.js';

export interface AnnouncementsDeps {
  opts: ResolvedOptions;
  store: KrtuStore;
  api: Api;
  clock: Clock;
  subject: () => string | null;
  /** The id of this launch's session (made before the session opens), or null without sessions. */
  session: () => string | null;
  /** A gate screen is up (update required, maintenance, the build switched off, a first launch offline): no window. */
  gateClosed: () => boolean;
  /** The announcements module as the kept config says (the last config this device read). */
  moduleInConfig: () => boolean;
  /** The player's statistics choice as this device knows it, and its version. */
  consent: () => { statsAllowed: boolean; consentVersion: number | null };
  /** Asks for a send soon (the client's own flush). */
  sendSoon: () => void;
  /** Sends the queues now (the deferred timer). */
  sendNow: () => void;
  log: (message: string) => void;
}

/**
 * The announcements of the app: the window's pages at a cold launch (`popup`), the "Announcements" section
 * (`inbox`), the unread badge, the open screen's checks and what the player did with them (an event queue
 * kept on the device). The window comes once per launch, only from a read this launch made, never from the copy;
 * a gate screen comes first. The reads write nothing; only the events tell the server what was shown.
 */
export class Announcements {
  private readonly copies: AnnouncementCopies;
  private readonly module = new AnnouncementModule();
  private readonly badges: AnnouncementBadges;
  private readonly events: AnnouncementEvents;
  private readonly window: PopupWindow;
  private readonly inboxReader: InboxReader;
  private readonly checks: AnnouncementChecks;
  private readonly screens = new Set<AnnouncementScreen>();
  private stopped = false;

  constructor(private readonly d: AnnouncementsDeps) {
    const { opts, api } = d;
    const locale = () => localeOf(opts.locale);
    const refused = (owner: string) => this.moduleRefused(owner);
    this.copies = new AnnouncementCopies({ clientId: opts.clientId, store: d.store, clock: d.clock });
    this.badges = new AnnouncementBadges({ subject: d.subject, moduleOff: () => this.module.off });
    this.events = new AnnouncementEvents({
      platform: opts.platform,
      build: opts.build,
      store: d.store,
      api,
      copies: this.copies,
      module: this.module,
      subject: d.subject,
      session: d.session,
      locale,
      consent: d.consent,
      sendSoon: d.sendSoon,
      sendNow: d.sendNow,
      unreadTaken: (owner, count) => this.badges.set(owner, count),
      stopped: () => this.stopped,
      log: d.log,
    });
    this.window = new PopupWindow({
      platform: opts.platform,
      api,
      copies: this.copies,
      module: this.module,
      badges: this.badges,
      events: this.events,
      subject: d.subject,
      session: d.session,
      locale,
      gateClosed: d.gateClosed,
      stopped: () => this.stopped,
      unreadCount: () => this.badges.count,
      moduleRefused: refused,
      arrive: (owner) => this.arrive(owner),
    });
    this.inboxReader = new InboxReader({
      platform: opts.platform,
      api,
      copies: this.copies,
      module: this.module,
      badges: this.badges,
      subject: d.subject,
      session: d.session,
      locale,
      moduleInConfig: d.moduleInConfig,
      serverNow: () => d.clock.serverNow(),
      stopped: () => this.stopped,
      moduleRefused: refused,
    });
    this.checks = new AnnouncementChecks({ platform: opts.platform, api, copies: this.copies, module: this.module, subject: d.subject, session: d.session, locale, moduleRefused: refused });
  }

  /** The shared settings in force: a larger `settingsVersion` only (answers may arrive out of order). */
  get settings(): AnnouncementSettings {
    return this.copies.settings;
  }

  // ── The module switch ──────────────────────────────────────────────────────

  /** A config read named the module's state (`remoteConfig.moduleOn('announcements')`). */
  configRead(on: boolean): void {
    const change = this.module.read(on);
    if (change === 'same') return;
    if (change === 'first') {
      // The first read of this run confirms the state: it is no change.
      if (!on) this.badges.tell();
      return;
    }
    if (!on) this.badges.forgetAll();
    this.badges.tell();
    for (const screen of this.screens) screen.moduleChanged(on);
    // Back on: the badge and the inbox are read again in this run (no window outside a launch).
    const owner = this.d.subject();
    if (on && owner) void this.inbox().catch(() => undefined);
  }

  /** A read answered `module_disabled` under a state that still holds: the module is off until the next config read. */
  private moduleRefused(owner: string): void {
    this.module.markOffByRead();
    this.badges.forgetAll();
    if (owner === this.d.subject()) this.badges.tell();
    for (const screen of this.screens) screen.moduleChanged(false);
  }

  // ── The badge ──────────────────────────────────────────────────────────────

  /** The unread announcements of the "Announcements" section (0 while the module is off or nobody plays). */
  get unreadCount(): number {
    return this.badges.count;
  }

  /** Called with the badge each time it changes. */
  onChanged(listener: (unreadCount: number) => void): () => void {
    return this.badges.onChanged(listener);
  }

  // ── A player's arrival ─────────────────────────────────────────────────────

  /**
   * A player plays: the badge from the copy kept for them, and at the launch's first player the launch read
   * (the window's pages, sent beside the rest of the start; nothing waits for it).
   */
  async arrive(owner: string): Promise<void> {
    await this.copies.loadShared();
    if (!this.badges.has(owner)) {
      const copy = await this.copies.loadCopy(owner);
      if (!this.badges.has(owner)) this.badges.seed(owner, copy.unreadCount);
      this.copies.remember(owner, [...(copy.popup?.pages ?? []), ...(copy.inbox?.items ?? [])].map((r) => ({ id: text(r.id), ticket: text(r.ticket) })));
    }
    if (owner === this.d.subject()) this.badges.tell();
    if (this.window.launched || this.stopped) return;
    this.window.beginLaunch(owner);
  }

  /** Another player plays, or nobody: the open window and screens are theirs no more. */
  playerChanged(): void {
    this.window.reset();
    for (const screen of [...this.screens]) screen.dispose();
    this.badges.tell();
  }

  // ── Reads ──────────────────────────────────────────────────────────────────

  /**
   * The window's pages for now, in order; none means no window. The first call of the launch takes the launch's
   * own read if it came within 3 seconds (it is waited for up to then): a later answer opens nothing at the main
   * menu. Every later call is a new read (a natural pause: back to the main menu), with only announcements that
   * were not a page yet in this launch. Empty while a gate screen is up, offline (the window never comes from
   * the copy), with the module off, and for an announcement whose close waits to be sent.
   */
  async popup(): Promise<AnnouncementPopup> {
    return this.window.popup();
  }

  /**
   * The "Announcements" section: at most the inbox size, newest first, closed ones included. Revalidated with
   * the kept ETag. Without an answer the kept copy comes back `stale` (none of its buttons work), less what
   * passed its own end by now, and nothing once the copy is older than `offlineDays`.
   */
  async inbox(): Promise<AnnouncementInbox> {
    return this.inboxReader.read();
  }

  /**
   * Asks the server about announcements on screen, by id, each on its own surface's rule (a list read is no
   * proof of a withdrawal). Sent in pieces the server allows (`too_many_items` splits the rest in the same call).
   * Null when no answer came within `timeoutMs` for some of them: those are missing from the result.
   */
  async check(items: ReadonlyArray<{ id: string; surface: AnnouncementSurface }>, options: { timeoutMs?: number } = {}): Promise<AnnouncementCheck[]> {
    return this.checks.check(items, options);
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
    return this.checks.checkTickets(owner, items, budgetMs, take);
  }

  // ── Screens ────────────────────────────────────────────────────────────────

  /**
   * Opens the window on `pages` (one window, its pages a carousel): every page enters this device's record and
   * an `offered` event is queued, the first page is seen (unless `markFirstSeen` is false: the ready-made screens pass false and call `screen.show(id)` when the first page is drawn, so a page that never reached the screen is never seen). The screen checks its announcements while it is open
   * and asks the server before a button opens anything; `close()` closes the pages the player looked at.
   */
  openWindow(pages: readonly AnnouncementItem[], options: { markFirstSeen?: boolean } = {}): AnnouncementScreen {
    const owner = this.d.subject();
    if (!owner) throw new KrtuworksError('signed_out', 'No player is signed in.');
    const screen = new AnnouncementScreen(this, owner, 'popup', pages);
    this.screens.add(screen);
    void this.markOffered(pages.map((p) => p.id)).catch(() => undefined);
    if (pages[0] && options.markFirstSeen !== false) screen.show(pages[0].id);
    screen.start();
    return screen;
  }

  /** Opens the "Announcements" section on `items` (an `inbox()` answer); `show(id)` opens one and reads it. */
  openInbox(items: readonly AnnouncementItem[], options: { stale?: boolean } = {}): AnnouncementScreen {
    const owner = this.d.subject();
    if (!owner) throw new KrtuworksError('signed_out', 'No player is signed in.');
    const screen = new AnnouncementScreen(this, owner, 'inbox', items, options.stale === true);
    this.screens.add(screen);
    if (!options.stale) screen.start();
    return screen;
  }

  /** @internal */
  screenClosed(screen: AnnouncementScreen): void {
    this.screens.delete(screen);
  }

  /** @internal */
  get refreshSeconds(): number {
    return this.copies.current.openRefreshSeconds;
  }

  /** @internal */
  get modulesOff(): boolean {
    return this.module.off;
  }

  /** @internal */
  get subjectNow(): string | null {
    return this.d.subject();
  }

  /** @internal */
  serverNow(): number {
    return this.d.clock.serverNow();
  }

  /** The app came back to the foreground: deferred events that are due go, an open "Announcements" section reads again. */
  foreground(): void {
    if (this.stopped) return;
    void this.events.anyDue(Date.now()).then((due) => {
      if (due) this.d.sendNow();
    });
    for (const screen of this.screens) if (screen.surface === 'inbox') void screen.reload();
  }

  // ── What the player did ────────────────────────────────────────────────────

  /**
   * The window opened with these pages: each enters this device's record (it is no page again here within its
   * repeat time) and an `offered` event is queued. A page is not seen by being offered.
   */
  async markOffered(ids: readonly string[]): Promise<void> {
    const owner = this.d.subject();
    if (!owner) return;
    await this.window.markOffered(owner, ids);
  }

  /**
   * The player looked at one page of the window (`popup`, once per page and window) or opened one announcement
   * in the "Announcements" section (`inbox`: it is read, and it never pops up again).
   */
  async markSeen(id: string, surface: AnnouncementSurface): Promise<void> {
    const owner = this.d.subject();
    if (!owner) return;
    const now = this.copies.nowSeconds();
    const impressionId = uuidV4();
    if (surface === 'popup') {
      if (!this.window.noteSeen(owner, id, impressionId, now)) return;
    } else {
      await this.inboxReader.noteViewed(owner, id, impressionId, now);
    }
    await this.events.enqueue(owner, id, 'seen', surface, impressionId, now, null);
  }

  /** The player pressed the announcement's button (after `check` said it is still there). The window then closes. */
  async click(id: string, surface: AnnouncementSurface = 'popup'): Promise<void> {
    const owner = this.d.subject();
    if (!owner) return;
    const now = this.copies.nowSeconds();
    const view = this.viewOf(owner, id, surface) ?? { impressionId: uuidV4(), seenAt: now };
    await this.inboxReader.readHere(owner, [id]);
    await this.events.enqueue(owner, id, 'click', surface, view.impressionId, now, view.seenAt);
  }

  /**
   * The window closed (any way: the close button, back, B, outside, a button that went somewhere): the pages
   * the player looked at in it never pop up again for them. Pages never looked at are not closed.
   */
  async close(ids: readonly string[], surface: AnnouncementSurface = 'popup'): Promise<void> {
    const owner = this.d.subject();
    if (!owner) return;
    const now = this.copies.nowSeconds();
    const closing: Array<{ id: string; impressionId: string; seenAt: number }> = [];
    for (const id of ids) {
      const view = this.viewOf(owner, id, surface);
      if (view) closing.push({ id, ...view });
    }
    if (surface === 'popup') this.window.end();
    if (!closing.length) return;
    await this.inboxReader.readHere(owner, closing.map((c) => c.id));
    for (const c of closing) await this.events.enqueue(owner, c.id, 'close', surface, c.impressionId, now, c.seenAt);
  }

  private viewOf(owner: string, id: string, surface: AnnouncementSurface): { impressionId: string; seenAt: number } | null {
    return surface === 'popup' ? this.window.viewOf(owner, id) : this.inboxReader.viewOf(owner, id);
  }

  /** How many events wait on this device for the signed-in player. */
  async waiting(): Promise<number> {
    return this.events.waiting();
  }

  /**
   * Sends the signed-in player's events in pieces of `eventsMax`, one request at a time, each piece of one
   * platform and build. Final answers leave the queue; `deferred` stays and is not chosen for 10 minutes, so it
   * never holds the entries behind it. Taken while the module is off as well.
   */
  async flush(): Promise<AnnouncementsFlushResult> {
    return this.events.flush();
  }

  // ── Owners ─────────────────────────────────────────────────────────────────

  /**
   * A merged account's queue moves to the player it was merged into (its tickets still hold there). The move
   * can be cut and run again: an entry the target holds already is not added twice; the source goes last.
   * Closes and clicks are never dropped by it, so the queue may hold more than 100 until they are sent.
   */
  async move(from: string, to: string): Promise<void> {
    if (from === to) return;
    await this.events.move(from, to);
    await this.copies.moveOffered(from, to);
  }

  /** The account is gone: its queue and copy go too. */
  async drop(owner: string): Promise<void> {
    this.badges.forget(owner);
    await allOf([() => this.events.drop(owner), () => this.copies.dropCopy(owner)]);
  }

  stop(): void {
    this.stopped = true;
    this.events.stopTimer();
    for (const screen of [...this.screens]) screen.dispose();
  }
}
