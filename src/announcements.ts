import type { Api } from './api.js';
import type { Clock } from './clock.js';
import type { ResolvedOptions } from './config.js';
import { KrtuworksError, isKrtuworksError } from './errors.js';
import { uuidV4, uuidV7 } from './ids.js';
import { withLock } from './locks.js';
import type { KrtuStore } from './store.js';

export type AnnouncementSurface = 'popup' | 'inbox';

export interface AnnouncementImage {
  url: string;
  width: number;
  height: number;
}

export interface AnnouncementButton {
  label: string;
  /** `url`: an https address, opened only on a press, in the system browser. `deeplink`: the game's own text, opened by nothing. */
  kind: 'url' | 'deeplink';
  target: string;
}

/** One announcement in the player's language. Body text is plain: keep its line breaks, add no markup. */
export interface AnnouncementItem {
  id: string;
  title: string;
  body: string;
  /** The language given: the exact tag asked for, else the language alone, else the announcement's default. */
  locale: string;
  image: AnnouncementImage | null;
  button: AnnouncementButton | null;
  priority: number;
  startsAt: string;
  /** The popup's end. */
  endsAt: string;
  inboxUntil: string;
  buttonUntil: string | null;
  repeatHours: number;
  /** The server's proof it gave this announcement to this player; the SDK sends it back with every event. */
  ticket: string;
}

export interface InboxAnnouncement extends AnnouncementItem {
  read: boolean;
  closed: boolean;
  /** The popup's time is over; the announcement stays in the inbox until `inboxUntil`. */
  popupEnded: boolean;
}

export interface AnnouncementPopup {
  /** The window's pages, in order. None: no window. */
  pages: AnnouncementItem[];
  /** More announcements wait for a later launch. */
  more: boolean;
  unreadCount: number;
}

export interface AnnouncementInbox {
  items: InboxAnnouncement[];
  unreadCount: number;
  /** True for the copy kept on this device (no server answer now): it may not be current, and its buttons do not work. */
  stale: boolean;
}

export type AnnouncementState = 'visible' | 'hidden' | 'withdrawn' | 'scheduled' | 'ended' | 'unknown' | 'deferred';

export interface AnnouncementCheck {
  id: string;
  surface: AnnouncementSurface;
  /**
   * visible: `item` is its current form · hidden, withdrawn, scheduled (that surface's time has not begun), ended
   * (that surface's time is over), unknown: take it off the screen · deferred: keep it, its button off, ask again.
   * A state this SDK does not know is taken off the screen too.
   */
  state: AnnouncementState;
  item: AnnouncementItem | null;
}

/** What a button press may open; the game opens it (a URL in the system browser, a deeplink in its own way). */
export interface AnnouncementAction {
  id: string;
  kind: 'url' | 'deeplink';
  target: string;
}

export interface AnnouncementSettings {
  openRefreshSeconds: number;
  offlineDays: number;
  settingsVersion: number;
}

export interface AnnouncementsFlushResult {
  sent: number;
  stoppedBy: string | null;
}

/** The ids of the events a player made: the server's answers name them. */
type EventType = 'offered' | 'seen' | 'click' | 'close';

interface QueuedEvent {
  entryId: string;
  owner: string;
  /** When it was made on this device (orders the queue). */
  madeMs: number;
  id: string;
  ticket: string;
  type: EventType;
  surface: AnnouncementSurface;
  impressionId: string;
  at: number;
  seenAt: number | null;
  statsAllowed: boolean;
  consentVersion: number | null;
  platform: string;
  build: string;
  /** A `deferred` answer: not chosen for a send before this moment. */
  deferredUntil: number | null;
  /** The merged account the entry moved from: its ticket names that account, so one `unknown` is not final yet. */
  mergedFrom?: string | null;
  /** The one retry after an `unknown` of a moved entry was used. */
  unknownRetried?: boolean;
}

type Raw = Record<string, unknown>;

interface Copy {
  popup: { revision: string; pages: Raw[]; more: boolean } | null;
  inbox: { etag: string; items: Raw[]; validatedAt: number } | null;
  unreadCount: number;
  nextChangeAt: string | null;
  /** This device's record of when each announcement was last a page here (unix seconds): `recent` of every read. */
  offered: Record<string, number>;
  /**
   * Request order on this device (every tab): each read takes the next number when it is sent, and an answer replaces
   * a part of the copy only when its number is above the one that part last took. A late older answer changes nothing.
   */
  seq?: number;
  popupSeq?: number;
  inboxSeq?: number;
  unreadSeq?: number;
}

interface Shared extends AnnouncementSettings {
  eventsMax: number;
  recentMax: number;
}

/** A refusal the server stands by for the module: the reads answer it while the owner keeps the module off. */
const MODULE_OFF = 'module_disabled';
/** The longest repeat time an announcement can have: an older record entry can no longer hold a page back. */
const RECORD_KEEP_SECONDS = 720 * 3600;
/** How long a launch's own read may take to still open the window at the main menu. */
export const LAUNCH_READ_MS = 3_000;
/** How long a button press waits for the server's word before it does nothing. */
export const PRESS_CHECK_MS = 2_000;
/** A `deferred` event waits this long before it is chosen again. */
export const DEFERRED_WAIT_MS = 10 * 60_000;
export const QUEUE_MAX = 100;
const DEFAULTS: Shared = { openRefreshSeconds: 50, offlineDays: 7, settingsVersion: 0, eventsMax: 30, recentMax: 1000 };

const text = (v: unknown): string => (typeof v === 'string' ? v : '');
const textOrNull = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const num = (v: unknown, fallback = 0): number => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
const list = (v: unknown): Raw[] => (Array.isArray(v) ? (v.filter((x) => x && typeof x === 'object' && !Array.isArray(x)) as Raw[]) : []);
const LOCALE = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{1,8})*$/;

/** Reads one announcement as the server sent it; one without an id or ticket is no announcement. */
export function announcementOf(raw: Raw): AnnouncementItem | null {
  const id = text(raw.id);
  const ticket = text(raw.ticket);
  if (!id || !ticket) return null;
  const image = raw.image && typeof raw.image === 'object' ? (raw.image as Raw) : null;
  const button = raw.button && typeof raw.button === 'object' ? (raw.button as Raw) : null;
  const kind = button?.kind === 'url' || button?.kind === 'deeplink' ? button.kind : null;
  return {
    id,
    title: text(raw.title),
    body: text(raw.body),
    locale: text(raw.locale),
    image: image && text(image.url) ? { url: text(image.url), width: num(image.width), height: num(image.height) } : null,
    button: button && kind && text(button.target) ? { label: text(button.label), kind, target: text(button.target) } : null,
    priority: num(raw.priority),
    startsAt: text(raw.startsAt),
    endsAt: text(raw.endsAt),
    inboxUntil: text(raw.inboxUntil),
    buttonUntil: textOrNull(raw.buttonUntil),
    repeatHours: num(raw.repeatHours, 24),
    ticket,
  };
}

function inboxOf(raw: Raw): InboxAnnouncement | null {
  const item = announcementOf(raw);
  return item ? { ...item, read: raw.read === true, closed: raw.closed === true, popupEnded: raw.popupEnded === true } : null;
}

const timeOf = (iso: string | null): number | null => {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
};

/** The button as it stands at `nowMs` (server time): none after its end. */
export function buttonAt(item: AnnouncementItem, nowMs: number): AnnouncementButton | null {
  if (!item.button) return null;
  const until = timeOf(item.buttonUntil);
  return until !== null && nowMs >= until ? null : item.button;
}

/**
 * The queue entry the queue may lose when it is full, in the order the three packages share: the oldest
 * `offered`, else the oldest popup `seen` of an announcement with no close or click waiting. Null: none (a
 * close or a click is never dropped for room).
 */
export function droppable(entries: readonly QueuedEvent[]): QueuedEvent | null {
  const offered = entries.find((e) => e.type === 'offered');
  if (offered) return offered;
  const closing = new Set(entries.filter((e) => e.type === 'close' || e.type === 'click').map((e) => e.id));
  return entries.find((e) => e.type === 'seen' && e.surface === 'popup' && !closing.has(e.id)) ?? null;
}

/** The entry an event joins instead of making a second one: the same announcement, type, surface, build, consent and ticket, not sent yet. */
function sameKind(a: QueuedEvent, b: Omit<QueuedEvent, 'entryId' | 'owner' | 'madeMs' | 'deferredUntil' | 'mergedFrom' | 'unknownRetried'>): boolean {
  return (
    a.id === b.id &&
    a.type === b.type &&
    a.surface === b.surface &&
    a.platform === b.platform &&
    a.build === b.build &&
    a.statsAllowed === b.statsAllowed &&
    a.consentVersion === b.consentVersion &&
    a.ticket === b.ticket
  );
}

/** `promise`'s value if it settles within `ms`, else null (the promise runs on). */
function within<T>(promise: Promise<T | null>, ms: number): Promise<T | null> {
  if (ms <= 0) return Promise.race([promise, Promise.resolve(null)]);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    (timer as { unref?: () => void }).unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(null);
      },
    );
  });
}

const byMade = (a: QueuedEvent, b: QueuedEvent): number => a.madeMs - b.madeMs || (a.entryId < b.entryId ? -1 : a.entryId > b.entryId ? 1 : 0);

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

interface ModuleTicket {
  generation: number;
  verified: boolean;
}

interface LaunchRead {
  owner: string;
  sentAt: number;
  arrivedAt: number | null;
  answer: Promise<AnnouncementPopup | null>;
  used: boolean;
}

/**
 * The announcements of the app: the window's pages at a cold launch (`popup`), the "Announcements" section
 * (`inbox`), the unread badge, the open screen's checks and what the player did with them (an event queue
 * kept on the device). The window comes once per launch, only from a read this launch made, never from the copy;
 * a gate screen comes first. The reads write nothing; only the events tell the server what was shown.
 */
export class Announcements {
  private shared: Shared = { ...DEFAULTS };
  private sharedLoaded = false;
  private readonly unread = new Map<string, number>();
  private readonly tickets = new Map<string, Map<string, string>>();
  /** Per player: the announcements that were pages in this launch (G10: none comes twice in one launch). */
  private readonly launchOffered = new Map<string, Set<string>>();
  private window: { owner: string; seen: Map<string, { impressionId: string; seenAt: number }> } | null = null;
  private readonly inboxViews = new Map<string, { owner: string; impressionId: string; seenAt: number }>();
  private readonly listeners = new Set<(unreadCount: number) => void>();
  private readonly screens = new Set<AnnouncementScreen>();
  private launch: LaunchRead | null = null;
  private launchDone = false;
  // The module's state in this run: the kept config only says what an offline launch shows.
  private moduleVerified = false;
  private moduleOnByConfig = true;
  private offByRead = false;
  private moduleGeneration = 0;
  private backoffUntil = 0;
  private wakeTimer: ReturnType<typeof setTimeout> | null = null;
  private flushing: Promise<AnnouncementsFlushResult> | null = null;
  private stopped = false;
  private lastMade = 0;

  constructor(private readonly d: AnnouncementsDeps) {}

  // ── Keys and the copy ──────────────────────────────────────────────────────

  private copyKey(owner: string): string {
    return `krtu:${this.d.opts.clientId}:announcements:${owner}`;
  }

  private queuePrefix(owner: string): string {
    return `${this.copyKey(owner)}:q:`;
  }

  private get sharedKey(): string {
    return `krtu:${this.d.opts.clientId}:announcements-settings`;
  }

  private async loadCopy(owner: string): Promise<Copy> {
    const kept = await this.d.store.get<Copy>(this.copyKey(owner));
    return kept ?? { popup: null, inbox: null, unreadCount: 0, nextChangeAt: null, offered: {} };
  }

  /** One read-modify-write of the copy at a time across this device's tabs. */
  private async editCopy<T>(owner: string, edit: (copy: Copy) => T | Promise<T>): Promise<T> {
    return withLock(`${this.copyKey(owner)}:lock`, async () => {
      const copy = await this.loadCopy(owner);
      const out = await edit(copy);
      await this.d.store.set(this.copyKey(owner), copy);
      return out;
    });
  }

  private async loadShared(): Promise<void> {
    if (this.sharedLoaded) return;
    this.sharedLoaded = true;
    const kept = await this.d.store.get<Shared>(this.sharedKey);
    if (kept && kept.settingsVersion >= this.shared.settingsVersion) this.shared = { ...DEFAULTS, ...kept };
  }

  private nowSeconds(): number {
    return Math.floor(this.d.clock.serverNow() / 1000);
  }

  /** The shared settings in force: a larger `settingsVersion` only (answers may arrive out of order). */
  get settings(): AnnouncementSettings {
    const { openRefreshSeconds, offlineDays, settingsVersion } = this.shared;
    return { openRefreshSeconds, offlineDays, settingsVersion };
  }

  private async takeSettings(json: Raw): Promise<void> {
    await this.loadShared();
    const version = typeof json.settingsVersion === 'number' && Number.isInteger(json.settingsVersion) ? json.settingsVersion : null;
    const eventsMax = typeof json.eventsMax === 'number' && json.eventsMax >= 1 ? Math.floor(json.eventsMax) : null;
    const recentMax = typeof json.recentMax === 'number' && json.recentMax >= 1 ? Math.floor(json.recentMax) : null;
    const news =
      (version !== null && version > this.shared.settingsVersion) ||
      (eventsMax !== null && eventsMax !== this.shared.eventsMax) ||
      (recentMax !== null && recentMax !== this.shared.recentMax);
    if (!news) return;
    await this.saveShared((stored) => {
      if (version !== null && version > stored.settingsVersion) {
        stored.settingsVersion = version;
        stored.openRefreshSeconds = Math.min(50, Math.max(10, num(json.openRefreshSeconds, DEFAULTS.openRefreshSeconds)));
        stored.offlineDays = Math.max(1, num(json.offlineDays, DEFAULTS.offlineDays));
      }
      if (eventsMax !== null) stored.eventsMax = eventsMax;
      if (recentMax !== null) stored.recentMax = recentMax;
    });
  }

  /**
   * One change of the shared settings at a time across this device's tabs: the stored record is read again under the
   * lock and changed there, so the values only ever move to a larger version, whatever this instance held.
   */
  private async saveShared(change: (stored: Shared) => void): Promise<void> {
    await withLock(`${this.sharedKey}:lock`, async () => {
      const stored: Shared = { ...DEFAULTS, ...((await this.d.store.get<Shared>(this.sharedKey)) ?? {}) };
      if (stored.settingsVersion < this.shared.settingsVersion) {
        stored.settingsVersion = this.shared.settingsVersion;
        stored.openRefreshSeconds = this.shared.openRefreshSeconds;
        stored.offlineDays = this.shared.offlineDays;
      }
      change(stored);
      await this.d.store.set(this.sharedKey, stored);
      this.shared = { ...stored };
    });
  }

  /** The next request number of `owner`'s reads on this device (see Copy.seq). */
  private async nextSeq(owner: string): Promise<number> {
    return this.editCopy(owner, (copy) => {
      copy.seq = (copy.seq ?? 0) + 1;
      return copy.seq;
    });
  }

  private remember(owner: string, items: Array<{ id: string; ticket: string }>): void {
    let map = this.tickets.get(owner);
    if (!map) this.tickets.set(owner, (map = new Map()));
    for (const item of items) map.set(item.id, item.ticket);
  }

  private async ticketOf(owner: string, id: string): Promise<string | null> {
    const known = this.tickets.get(owner)?.get(id);
    if (known) return known;
    const copy = await this.loadCopy(owner);
    const raw = [...(copy.popup?.pages ?? []), ...(copy.inbox?.items ?? [])].find((r) => r.id === id);
    return raw ? text(raw.ticket) || null : null;
  }

  // ── The module switch ──────────────────────────────────────────────────────

  /** Off: the reads answered `module_disabled` since the last config read, or the config read in this run says off. */
  private moduleOff(): boolean {
    return this.offByRead || (this.moduleVerified && !this.moduleOnByConfig);
  }

  private moduleTicket(): ModuleTicket {
    return { generation: this.moduleGeneration, verified: this.moduleVerified };
  }

  /**
   * Whether an answer sent under `ticket` may be applied: none from before a real change of the module's
   * state; one sent before this run's first config read only when it agrees with what that read said.
   */
  private applies(ticket: ModuleTicket, saw: 'on' | 'off'): boolean {
    if (ticket.generation !== this.moduleGeneration) return false;
    if (!ticket.verified && this.moduleVerified) return saw === (this.moduleOnByConfig ? 'on' : 'off');
    return true;
  }

  /** A config read named the module's state (`remoteConfig.moduleOn('announcements')`). */
  configRead(on: boolean): void {
    this.offByRead = false;
    if (!this.moduleVerified) {
      // The first read of this run confirms the state: it is no change.
      this.moduleVerified = true;
      this.moduleOnByConfig = on;
      if (!on) this.tellUnread();
      return;
    }
    if (on === this.moduleOnByConfig) return;
    this.moduleOnByConfig = on;
    this.moduleGeneration += 1;
    if (!on) this.forgetBadges();
    this.tellUnread();
    for (const screen of this.screens) screen.moduleChanged(on);
    // Back on: the badge and the inbox are read again in this run (no window outside a launch).
    const owner = this.d.subject();
    if (on && owner) void this.inbox().catch(() => undefined);
  }

  /** Off: no badge survives into a later on (that one is read anew). */
  private forgetBadges(): void {
    for (const owner of this.unread.keys()) this.unread.set(owner, 0);
  }

  private markOffByRead(owner: string): void {
    this.offByRead = true;
    this.forgetBadges();
    if (owner === this.d.subject()) this.tellUnread();
    for (const screen of this.screens) screen.moduleChanged(false);
  }

  // ── The badge ──────────────────────────────────────────────────────────────

  /** The unread announcements of the "Announcements" section (0 while the module is off or nobody plays). */
  get unreadCount(): number {
    const owner = this.d.subject();
    if (!owner || this.moduleOff()) return 0;
    return this.unread.get(owner) ?? 0;
  }

  /** Called with the badge each time it changes. */
  onChanged(listener: (unreadCount: number) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private lastTold: number | null = null;

  private tellUnread(): void {
    const value = this.unreadCount;
    if (value === this.lastTold) return;
    this.lastTold = value;
    for (const listener of this.listeners) {
      try {
        listener(value);
      } catch {
        // the app's listener
      }
    }
  }

  private setUnread(owner: string, value: number): void {
    this.unread.set(owner, Math.max(0, Math.floor(value)));
    if (owner === this.d.subject()) this.tellUnread();
  }

  // ── A player's arrival ─────────────────────────────────────────────────────

  /**
   * A player plays: the badge from the copy kept for them, and at the launch's first player the launch read
   * (the window's pages, sent beside the rest of the start; nothing waits for it).
   */
  async arrive(owner: string): Promise<void> {
    await this.loadShared();
    if (!this.unread.has(owner)) {
      const copy = await this.loadCopy(owner);
      if (!this.unread.has(owner)) this.unread.set(owner, copy.unreadCount);
      this.remember(owner, [...(copy.popup?.pages ?? []), ...(copy.inbox?.items ?? [])].map((r) => ({ id: text(r.id), ticket: text(r.ticket) })));
    }
    if (owner === this.d.subject()) this.tellUnread();
    if (this.launchDone || this.stopped) return;
    this.launchDone = true;
    const read: LaunchRead = { owner, sentAt: Date.now(), arrivedAt: null, answer: Promise.resolve(null), used: false };
    read.answer = this.readPopup(owner).finally(() => {
      read.arrivedAt = Date.now();
    });
    this.launch = read;
  }

  /** Another player plays, or nobody: the open window and screens are theirs no more. */
  playerChanged(): void {
    this.window = null;
    for (const screen of [...this.screens]) screen.dispose();
    this.tellUnread();
  }

  // ── Reads ──────────────────────────────────────────────────────────────────

  private locale(): string | undefined {
    const tag = this.d.opts.locale ?? (typeof navigator === 'undefined' ? undefined : navigator.language);
    return tag && LOCALE.test(tag) ? tag : undefined;
  }

  /** The server's popup read for `owner`, its copy updated; null without an answer (offline, unavailable, the module off). */
  private async readPopup(owner: string): Promise<AnnouncementPopup | null> {
    if (this.moduleOff()) return null;
    await this.loadShared();
    const copy = await this.loadCopy(owner);
    const now = this.nowSeconds();
    // The whole record goes, newest first: only past recentMax (a broken or very long offline record) is it cut.
    const recent = Object.entries(copy.offered)
      .filter(([, at]) => at > now - RECORD_KEEP_SECONDS)
      .map(([id, at]) => ({ id, at }))
      .sort((a, b) => b.at - a.at)
      .slice(0, this.shared.recentMax);
    const session = this.d.session();
    const locale = this.locale();
    const ticket = this.moduleTicket();
    const seq = await this.nextSeq(owner);
    let json: Raw;
    try {
      const answer = await this.d.api.player('/v1/me/announcements/popup', {
        method: 'POST',
        owner,
        json: {
          platform: this.d.opts.platform,
          ...(locale ? { locale } : {}),
          ...(session ? { session } : {}),
          ...(copy.popup?.revision ? { knownRevision: copy.popup.revision } : {}),
          recent,
        },
      });
      json = (answer.json ?? {}) as Raw;
    } catch (err) {
      if (isKrtuworksError(err, MODULE_OFF) && this.applies(ticket, 'off')) this.markOffByRead(owner);
      return null;
    }
    if (!this.applies(ticket, 'on')) return null;
    await this.takeSettings(json);
    const unchanged = json.unchanged === true;
    const result = await this.editCopy(owner, (kept) => {
      if (unchanged) {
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
      for (const [id, at] of Object.entries(kept.offered)) if (at <= this.nowSeconds() - RECORD_KEEP_SECONDS) delete kept.offered[id];
      return { pages, more: json.more === true, unreadCount: kept.unreadCount, badge, newest };
    });
    if (!result) return null;
    if (result.badge) this.setUnread(owner, result.unreadCount);
    // A read that started before the copy's newest one gives the caller nothing: its pages may have been withdrawn since.
    if (result.newest === false) return null;
    const pages = result.pages.map(announcementOf).filter((p): p is AnnouncementItem => p !== null);
    this.remember(owner, pages);
    return { pages, more: result.more, unreadCount: result.unreadCount };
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
    const none = (): AnnouncementPopup => ({ pages: [], more: false, unreadCount: this.unreadCount });
    if (!owner || this.stopped || this.d.gateClosed() || this.moduleOff()) return none();
    let answer: AnnouncementPopup | null;
    // Asked before the start reached it: this call makes the launch read.
    if (!this.launchDone) await this.arrive(owner);
    const launch = this.launch;
    if (launch && launch.owner === owner && !launch.used) {
      launch.used = true;
      if (launch.arrivedAt !== null && launch.arrivedAt - launch.sentAt > LAUNCH_READ_MS) {
        // It came late, before this call: held answers are not kept; the pause reads again.
        answer = await this.readPopup(owner);
      } else {
        answer = await within(launch.answer, launch.sentAt + LAUNCH_READ_MS - Date.now());
        if (launch.arrivedAt === null || launch.arrivedAt - launch.sentAt > LAUNCH_READ_MS) answer = null;
      }
    } else {
      answer = await this.readPopup(owner);
    }
    if (!answer || this.d.gateClosed() || this.d.subject() !== owner || this.moduleOff()) return none();
    const shown = this.launchOffered.get(owner) ?? new Set<string>();
    const closing = new Set((await this.entries(owner)).filter((e) => e.type === 'close' || e.type === 'click').map((e) => e.id));
    const pages = answer.pages.filter((p) => !shown.has(p.id) && !closing.has(p.id));
    return { pages, more: answer.more, unreadCount: this.unreadCount };
  }

  /**
   * The "Announcements" section: at most the inbox size, newest first, closed ones included. Revalidated with
   * the kept ETag. Without an answer the kept copy comes back `stale` (none of its buttons work), less what
   * passed its own end by now, and nothing once the copy is older than `offlineDays`.
   */
  async inbox(): Promise<AnnouncementInbox> {
    const owner = this.d.subject();
    if (!owner || this.stopped || this.moduleOff()) return { items: [], unreadCount: 0, stale: false };
    await this.loadShared();
    const copy = await this.loadCopy(owner);
    const session = this.d.session();
    const locale = this.locale();
    const ticket = this.moduleTicket();
    const sentEtag = copy.inbox?.etag ?? null;
    const seq = await this.nextSeq(owner);
    try {
      const answer = await this.d.api.player('/v1/me/announcements/inbox', {
        owner,
        query: { platform: this.d.opts.platform, locale, session },
        headers: sentEtag ? { 'if-none-match': sentEtag } : {},
        accept: [304],
      });
      if (!this.applies(ticket, 'on') || this.d.subject() !== owner) return { items: [], unreadCount: this.unreadCount, stale: false };
      const now = this.d.clock.serverNow();
      if (answer.status === 304) {
        // Only the copy this request named is confirmed: a newer answer may have replaced it meanwhile.
        const kept = await this.editCopy(owner, (c) => {
          if (c.inbox && c.inbox.etag === sentEtag && seq > (c.inboxSeq ?? 0)) {
            c.inbox.validatedAt = now;
            c.inboxSeq = seq;
          }
          return c;
        });
        return this.inboxView(owner, kept, false);
      }
      const json = (answer.json ?? {}) as Raw;
        await this.takeSettings(json);
      let badge = false;
      const kept = await this.editCopy(owner, (c) => {
        // A late older answer leaves the newer copy (no withdrawn item, no old badge comes back).
        if (seq > (c.inboxSeq ?? 0)) {
          c.inboxSeq = seq;
          c.inbox = { etag: answer.headers.get('etag') ?? '', items: list(json.items), validatedAt: this.d.clock.serverNow() };
        }
        if (seq > (c.unreadSeq ?? 0)) {
          c.unreadSeq = seq;
          c.unreadCount = num(json.unreadCount);
          badge = true;
        }
        return c;
      });
      if (badge) this.setUnread(owner, kept.unreadCount);
      return this.inboxView(owner, kept, false);
    } catch (err) {
      if (isKrtuworksError(err, MODULE_OFF)) {
        if (this.applies(ticket, 'off')) this.markOffByRead(owner);
        return { items: [], unreadCount: 0, stale: false };
      }
      if (isKrtuworksError(err, 'context_changed') || this.d.subject() !== owner) return { items: [], unreadCount: this.unreadCount, stale: false };
      return this.inboxView(owner, await this.loadCopy(owner), true);
    }
  }

  private inboxView(owner: string, copy: Copy, stale: boolean): AnnouncementInbox {
    if (this.moduleOff() || (stale && !this.d.moduleInConfig())) return { items: [], unreadCount: 0, stale };
    const inbox = copy.inbox;
    const now = this.d.clock.serverNow();
    if (!inbox) return { items: [], unreadCount: this.unreadCount, stale };
    if (stale && now - inbox.validatedAt > this.shared.offlineDays * 86_400_000) return { items: [], unreadCount: this.unreadCount, stale };
    const items = list(inbox.items)
      .map(inboxOf)
      .filter((i): i is InboxAnnouncement => i !== null)
      .filter((i) => !stale || (timeOf(i.inboxUntil) ?? Infinity) > now)
      .map((i) => (stale ? { ...i, button: buttonAt(i, now) } : i));
    this.remember(owner, items);
    return { items, unreadCount: this.unreadCount, stale };
  }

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
      const ticket = await this.ticketOf(owner, item.id);
      if (ticket) asked.push({ id: item.id, ticket, surface: item.surface });
    }
    return this.checkTickets(owner, asked, options.timeoutMs ?? null, () => undefined);
  }

  private maxItems = Number.POSITIVE_INFINITY;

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
    const ticket = this.moduleTicket();
    while (rest.length) {
      if (this.moduleOff()) break;
      const left = deadline === null ? undefined : deadline - Date.now();
      if (left !== undefined && left <= 0) break;
      const piece = rest.slice(0, Number.isFinite(this.maxItems) ? this.maxItems : rest.length);
      const locale = this.locale();
      const session = this.d.session();
      let json: Raw;
      try {
        const answer = await this.d.api.player('/v1/me/announcements/check', {
          method: 'POST',
          owner,
          timeoutMs: left,
          json: { platform: this.d.opts.platform, ...(locale ? { locale } : {}), ...(session ? { session } : {}), items: piece },
        });
        json = (answer.json ?? {}) as Raw;
      } catch (err) {
        if (isKrtuworksError(err, 'too_many_items') && typeof err.details.maxItems === 'number' && err.details.maxItems >= 1) {
          // The limit fell: the rest goes in smaller pieces, in this same round.
          this.maxItems = Math.floor(err.details.maxItems);
          continue;
        }
        if (isKrtuworksError(err, MODULE_OFF) && this.applies(ticket, 'off')) this.markOffByRead(owner);
        break;
      }
      if (!this.applies(ticket, 'on')) break;
        await this.takeSettings(json);
      const results: AnnouncementCheck[] = list(json.items).map((r) => {
        const state = text(r.state) as AnnouncementState;
        const item = r.item && typeof r.item === 'object' ? announcementOf(r.item as Raw) : null;
        return { id: text(r.id), surface: (r.surface === 'inbox' ? 'inbox' : 'popup') as AnnouncementSurface, state, item: state === 'visible' ? item : null };
      });
      this.remember(owner, results.flatMap((r) => (r.item ? [r.item] : [])));
      out.push(...results);
      take(results);
      rest = rest.slice(piece.length);
    }
    return out;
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
    return this.shared.openRefreshSeconds;
  }

  /** @internal */
  get modulesOff(): boolean {
    return this.moduleOff();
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
    const now = Date.now();
    void this.dueEntries(now).then((due) => {
      if (due) this.d.sendNow();
    });
    for (const screen of this.screens) if (screen.surface === 'inbox') void screen.reload();
  }

  private async dueEntries(now: number): Promise<boolean> {
    const owner = this.d.subject();
    if (!owner) return false;
    return (await this.entries(owner)).some((e) => e.deferredUntil !== null && e.deferredUntil <= now);
  }

  // ── Events ─────────────────────────────────────────────────────────────────

  /**
   * The window opened with these pages: each enters this device's record (it is no page again here within its
   * repeat time) and an `offered` event is queued. A page is not seen by being offered.
   */
  async markOffered(ids: readonly string[]): Promise<void> {
    const owner = this.d.subject();
    if (!owner) return;
    const now = this.nowSeconds();
    let shown = this.launchOffered.get(owner);
    if (!shown) this.launchOffered.set(owner, (shown = new Set()));
    for (const id of ids) shown.add(id);
    this.window = { owner, seen: new Map() };
    await this.editCopy(owner, (copy) => {
      for (const id of ids) copy.offered[id] = now;
    });
    for (const id of ids) await this.queue(owner, id, 'offered', 'popup', uuidV4(), now, null);
  }

  /**
   * The player looked at one page of the window (`popup`, once per page and window) or opened one announcement
   * in the "Announcements" section (`inbox`: it is read, and it never pops up again).
   */
  async markSeen(id: string, surface: AnnouncementSurface): Promise<void> {
    const owner = this.d.subject();
    if (!owner) return;
    const now = this.nowSeconds();
    const impressionId = uuidV4();
    if (surface === 'popup') {
      if (!this.window || this.window.owner !== owner) this.window = { owner, seen: new Map() };
      if (this.window.seen.has(id)) return;
      this.window.seen.set(id, { impressionId, seenAt: now });
    } else {
      this.inboxViews.set(id, { owner, impressionId, seenAt: now });
      await this.readHere(owner, [id]);
    }
    await this.queue(owner, id, 'seen', surface, impressionId, now, null);
  }

  /** The player pressed the announcement's button (after `check` said it is still there). The window then closes. */
  async click(id: string, surface: AnnouncementSurface = 'popup'): Promise<void> {
    const owner = this.d.subject();
    if (!owner) return;
    const now = this.nowSeconds();
    const view = this.viewOf(owner, id, surface) ?? { impressionId: uuidV4(), seenAt: now };
    await this.readHere(owner, [id]);
    await this.queue(owner, id, 'click', surface, view.impressionId, now, view.seenAt);
  }

  /**
   * The window closed (any way: the close button, back, B, outside, a button that went somewhere): the pages
   * the player looked at in it never pop up again for them. Pages never looked at are not closed.
   */
  async close(ids: readonly string[], surface: AnnouncementSurface = 'popup'): Promise<void> {
    const owner = this.d.subject();
    if (!owner) return;
    const now = this.nowSeconds();
    const closing: Array<{ id: string; impressionId: string; seenAt: number }> = [];
    for (const id of ids) {
      const view = this.viewOf(owner, id, surface);
      if (view) closing.push({ id, ...view });
    }
    if (surface === 'popup') this.window = null;
    if (!closing.length) return;
    await this.readHere(owner, closing.map((c) => c.id));
    for (const c of closing) await this.queue(owner, c.id, 'close', surface, c.impressionId, now, c.seenAt);
  }

  private viewOf(owner: string, id: string, surface: AnnouncementSurface): { impressionId: string; seenAt: number } | null {
    if (surface === 'popup') return this.window?.owner === owner ? (this.window.seen.get(id) ?? null) : null;
    const view = this.inboxViews.get(id);
    return view && view.owner === owner ? { impressionId: view.impressionId, seenAt: view.seenAt } : null;
  }

  /** Read and closed on this device at once (the badge too), before the server's word. */
  private async readHere(owner: string, ids: readonly string[]): Promise<void> {
    const unread = await this.editCopy(owner, (copy) => {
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
    if (unread !== null) this.setUnread(owner, Math.min(unread, this.unread.get(owner) ?? unread));
  }

  private async entries(owner: string): Promise<QueuedEvent[]> {
    const keys = await this.d.store.keys(this.queuePrefix(owner));
    const out: QueuedEvent[] = [];
    for (const key of keys) {
      const entry = await this.d.store.get<QueuedEvent>(key);
      if (entry) out.push(entry);
    }
    return out.sort(byMade);
  }

  /** How many events wait on this device for the signed-in player. */
  async waiting(): Promise<number> {
    const owner = this.d.subject();
    return owner ? (await this.entries(owner)).length : 0;
  }

  private async queue(owner: string, id: string, type: EventType, surface: AnnouncementSurface, impressionId: string, at: number, seenAt: number | null): Promise<void> {
    const ticket = await this.ticketOf(owner, id);
    if (!ticket) {
      this.d.log(`announcements: ${type} of ${id} not kept: the SDK has no ticket for it`);
      return;
    }
    const { statsAllowed, consentVersion } = this.d.consent();
    const event = { id, ticket, type, surface, impressionId, at, seenAt, statsAllowed, consentVersion, platform: this.d.opts.platform, build: this.d.opts.build };
    await withLock(`${this.queuePrefix(owner)}lock`, async () => {
      const entries = await this.entries(owner);
      const same = entries.find((e) => sameKind(e, event));
      if (same) {
        if (type === 'seen' && at < same.at) await this.d.store.set(this.queuePrefix(owner) + same.entryId, { ...same, at });
        return;
      }
      if (entries.length >= QUEUE_MAX) {
        const lose = droppable(entries);
        if (!lose) {
          this.d.log(`announcements: the event queue is full of closes and clicks; ${type} of ${id} was not kept`);
          return;
        }
        await this.d.store.delete(this.queuePrefix(owner) + lose.entryId);
      }
      // Strictly growing on this device: two events of one millisecond keep the order they were made in.
      this.lastMade = Math.max(Date.now(), this.lastMade + 1);
      const entry: QueuedEvent = { entryId: uuidV7(), owner, madeMs: this.lastMade, deferredUntil: null, ...event };
      await this.d.store.set(this.queuePrefix(owner) + entry.entryId, entry);
    });
    this.d.sendSoon();
  }

  /**
   * Sends the signed-in player's events in pieces of `eventsMax`, one request at a time, each piece of one
   * platform and build. Final answers leave the queue; `deferred` stays and is not chosen for 10 minutes, so it
   * never holds the entries behind it. Taken while the module is off as well.
   */
  async flush(): Promise<AnnouncementsFlushResult> {
    this.flushing ??= this.send().finally(() => {
      this.flushing = null;
    });
    return this.flushing;
  }

  private async send(): Promise<AnnouncementsFlushResult> {
    const owner = this.d.subject();
    if (!owner || this.stopped) return { sent: 0, stoppedBy: null };
    await this.loadShared();
    const result = await withLock(`${this.queuePrefix(owner)}send`, () => this.sendFor(owner));
    await this.wakeLater(owner);
    return result;
  }

  private async sendFor(owner: string): Promise<AnnouncementsFlushResult> {
    let sent = 0;
    // An entry is sent once per flush: one the server left unanswered waits for the next.
    const answered = new Set<string>();
    for (;;) {
      if (Date.now() < this.backoffUntil) return { sent, stoppedBy: 'events_rate_limited' };
      const now = Date.now();
      const ready = (await this.entries(owner)).filter((e) => !answered.has(e.entryId) && (e.deferredUntil === null || e.deferredUntil <= now));
      if (!ready.length) return { sent, stoppedBy: null };
      const first = ready[0]!;
      const piece = ready.filter((e) => e.platform === first.platform && e.build === first.build).slice(0, this.shared.eventsMax);
      const locale = this.locale();
      const session = this.d.session();
      const ticket = this.moduleTicket();
      const seq = await this.nextSeq(owner);
      let json: Raw;
      try {
        const answer = await this.d.api.player('/v1/me/announcements/events', {
          method: 'POST',
          owner,
          json: {
            platform: first.platform,
            build: first.build,
            ...(locale ? { locale } : {}),
            ...(session ? { session } : {}),
            events: piece.map((e) => ({
              entryId: e.entryId,
              id: e.id,
              ticket: e.ticket,
              statsAllowed: e.statsAllowed,
              consentVersion: e.consentVersion,
              type: e.type,
              surface: e.surface,
              impressionId: e.impressionId,
              at: e.at,
              ...(e.seenAt !== null ? { seenAt: e.seenAt } : {}),
            })),
          },
        });
        json = (answer.json ?? {}) as Raw;
      } catch (err) {
        if (!(err instanceof KrtuworksError)) return { sent, stoppedBy: 'error' };
        if (err.code === 'too_many_events' && typeof err.details.eventsMax === 'number' && err.details.eventsMax >= 1) {
          const size = Math.floor(err.details.eventsMax);
          // Only the piece size moves: the settings' version and values stay what the stored record holds.
          await this.saveShared((stored) => {
            stored.eventsMax = size;
          });
          continue;
        }
        if (err.status === 429) {
          this.backoffUntil = Date.now() + Math.max(1, err.retryAfter ?? 60) * 1000;
          return { sent, stoppedBy: err.code };
        }
        if (err.keepsQueued) return { sent, stoppedBy: err.code };
        if (err.code === 'account_deleted') return { sent, stoppedBy: err.code };
        // The piece itself was refused (a malformed body): it would block every send after it.
        this.d.log(`announcements: ${piece.length} events refused (${err.code}) and dropped`);
        for (const e of piece) await this.d.store.delete(this.queuePrefix(owner) + e.entryId);
        continue;
      }
      const statusOf = new Map(list(json.results).map((r) => [text(r.entryId), text(r.status)]));
      for (const e of piece) {
        answered.add(e.entryId);
        const status = statusOf.get(e.entryId);
        if (status === 'unknown' && e.mergedFrom && !e.unknownRetried) {
          // Moved from a merged account: the server may not have followed the merge yet. Tried once more later.
          await this.d.store.set(this.queuePrefix(owner) + e.entryId, { ...e, unknownRetried: true, deferredUntil: Date.now() + DEFERRED_WAIT_MS });
        } else if (status === 'ok' || status === 'duplicate' || status === 'unknown' || status === 'closed') {
          await this.d.store.delete(this.queuePrefix(owner) + e.entryId);
          if (status === 'ok') sent += 1;
        } else if (status === 'deferred') {
          await this.d.store.set(this.queuePrefix(owner) + e.entryId, { ...e, deferredUntil: Date.now() + DEFERRED_WAIT_MS });
        }
      }
      if (typeof json.unreadCount === 'number' && this.applies(ticket, 'on') && !this.moduleOff()) {
        const count = json.unreadCount;
        const taken = await this.editCopy(owner, (copy) => {
          if (seq <= (copy.unreadSeq ?? 0)) return false;
          copy.unreadSeq = seq;
          copy.unreadCount = count;
          return true;
        });
        if (taken) this.setUnread(owner, count);
      }
    }
  }

  /** One timer at the earliest moment a deferred event or the rate limit's wait ends: the queue goes then by itself. */
  private async wakeLater(owner: string): Promise<void> {
    if (this.stopped) return;
    const times = (await this.entries(owner)).map((e) => e.deferredUntil).filter((t): t is number => t !== null);
    if (this.backoffUntil > Date.now()) times.push(this.backoffUntil);
    if (this.wakeTimer) clearTimeout(this.wakeTimer);
    this.wakeTimer = null;
    if (!times.length) return;
    const wait = Math.max(0, Math.min(...times) - Date.now());
    this.wakeTimer = setTimeout(() => {
      this.wakeTimer = null;
      this.d.sendNow();
    }, wait);
    (this.wakeTimer as { unref?: () => void }).unref?.();
  }

  // ── Owners ─────────────────────────────────────────────────────────────────

  /**
   * A merged account's queue moves to the player it was merged into (its tickets still hold there). The move
   * can be cut and run again: an entry the target holds already is not added twice; the source goes last.
   * Closes and clicks are never dropped by it, so the queue may hold more than 100 until they are sent.
   */
  async move(from: string, to: string): Promise<void> {
    if (from === to) return;
    const [a, b] = [from, to].sort();
    await withLock(`${this.queuePrefix(a!)}lock`, () =>
      withLock(`${this.queuePrefix(b!)}lock`, async () => {
        const source = await this.entries(from);
        if (source.length) {
          const target = await this.entries(to);
          const held = new Set(target.map((e) => e.entryId));
          for (const e of source) if (!held.has(e.entryId)) await this.d.store.set(this.queuePrefix(to) + e.entryId, { ...e, owner: to, mergedFrom: e.mergedFrom ?? from });
          let all = await this.entries(to);
          while (all.length > QUEUE_MAX) {
            const lose = droppable(all);
            if (!lose) break;
            await this.d.store.delete(this.queuePrefix(to) + lose.entryId);
            all = all.filter((e) => e.entryId !== lose.entryId);
          }
          for (const e of source) await this.d.store.delete(this.queuePrefix(from) + e.entryId);
        }
      }),
    );
    // This device's record is the device's: the merged account's entries hold pages back for the player too.
    const old = await this.d.store.get<Copy>(this.copyKey(from));
    if (old) {
      await this.editCopy(to, (copy) => {
        for (const [id, at] of Object.entries(old.offered)) copy.offered[id] = Math.max(copy.offered[id] ?? 0, at);
      });
      await this.d.store.delete(this.copyKey(from));
    }
  }

  /** The account is gone: its queue and copy go too. */
  async drop(owner: string): Promise<void> {
    for (const key of await this.d.store.keys(this.queuePrefix(owner))) await this.d.store.delete(key);
    await this.d.store.delete(this.copyKey(owner));
    this.unread.delete(owner);
  }

  stop(): void {
    this.stopped = true;
    if (this.wakeTimer) clearTimeout(this.wakeTimer);
    this.wakeTimer = null;
    for (const screen of [...this.screens]) screen.dispose();
  }
}

interface ScreenEntry {
  item: AnnouncementItem;
  /** The server confirmed it on this screen at least once: until then its button does nothing (it may have been withdrawn on the way). */
  checked: boolean;
  /** Not confirmed by the server lately (deferred, or no answer within the round): its button does not work. */
  uncertain: boolean;
  /** The newest request whose answer was applied to this entry. */
  applied: number;
}

/**
 * An open window or "Announcements" section. While it is open its announcements are checked by id every
 * `openRefreshSeconds` (the first round at once), each round within `60 - openRefreshSeconds` seconds: a
 * withdrawn, ended or hidden one leaves the screen, a visible one takes its current text and button, one
 * that could not be confirmed keeps its place with its button off. A button press asks the server first (at
 * most 2 seconds) and opens at most once. Answers are applied per announcement, newest request first: an
 * older answer never brings back what a newer one took away. A window may show an announcement withdrawn just
 * before it opened until the first check (at once) takes it away; its button does nothing before that check.
 */
export class AnnouncementScreen {
  private readonly entries: ScreenEntry[];
  private readonly listeners = new Set<() => void>();
  private requests = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private roundStarted = 0;
  private open = true;
  private shown: string | null = null;
  /** A press already gave its action: a screen gives at most one. */
  private acted = false;
  private readonly closeWaiters = new Set<() => void>();

  /** @internal */
  constructor(
    private readonly owner: Announcements,
    private readonly subject: string,
    readonly surface: AnnouncementSurface,
    items: readonly AnnouncementItem[],
    stale = false,
  ) {
    this.entries = items.map((item) => ({ item, checked: false, uncertain: stale, applied: 0 }));
    this.fromCopy = stale;
  }

  private fromCopy: boolean;

  /** True while the screen shows an offline copy (a section opened without an answer): cleared by the first successful read. */
  get stale(): boolean {
    return this.fromCopy;
  }

  /** The announcements on the screen now, in order. */
  get items(): AnnouncementItem[] {
    return this.entries.map((e) => e.item);
  }

  get isOpen(): boolean {
    return this.open;
  }

  /** The page (window) or the announcement (section) the player has open now. */
  get current(): string | null {
    return this.shown;
  }

  /** True when the announcement could not be confirmed lately: show "may not be up to date", its button off. */
  uncertain(id: string): boolean {
    return this.entries.find((e) => e.item.id === id)?.uncertain ?? false;
  }

  /** The button to draw for the announcement now: none after its end or while it is uncertain. */
  button(id: string): AnnouncementButton | null {
    const entry = this.entries.find((e) => e.item.id === id);
    if (!entry || entry.uncertain) return null;
    return buttonAt(entry.item, this.owner.serverNow());
  }

  /** True once a check of this screen confirmed the announcement (a press before that waits for it). */
  confirmed(id: string): boolean {
    return this.entries.find((e) => e.item.id === id)?.checked ?? false;
  }

  /** Called whenever the screen's announcements change (one left, a text or button changed, one became uncertain). */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private changed(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // the app's listener
      }
    }
  }

  /**
   * The player is on this page (window: seen, once per page) or opened this announcement (section: read). Null: the
   * player left it (back to the list), so a press still waiting for its answer opens nothing.
   */
  show(id: string | null): void {
    if (id === null) {
      if (this.open) this.shown = null;
      return;
    }
    if (!this.open || !this.entries.some((e) => e.item.id === id)) return;
    this.shown = id;
    void this.owner.markSeen(id, this.surface).catch(() => undefined);
  }

  /**
   * The player pressed the button of `id`. The server is asked first (at most 2 seconds): the action comes back
   * only while the announcement is still there with a button, the screen is still open and the player still on
   * it, and with the button's CURRENT target. Null: open nothing; show "This announcement is no longer available"
   * (or nothing for a screen that closed). A screen gives at most one action: the press that gets it closes the
   * screen (a window also closes the pages looked at). A press before the screen's first check confirmed the
   * announcement waits for that check (it leaves, turns uncertain or is confirmed), then asks as above. A press the
   * server does not answer in time leaves the announcement uncertain: its button off until a round confirms it.
   */
  async press(id: string): Promise<AnnouncementAction | null> {
    let entry = this.entries.find((e) => e.item.id === id);
    if (!this.open || this.acted || !entry || !this.button(id)) return null;
    if (!entry.checked) {
      await this.firstCheck(id);
      entry = this.entries.find((e) => e.item.id === id);
      if (!this.open || this.acted || !entry || !entry.checked || !this.button(id)) return null;
    }
    const request = (this.requests += 1);
    let answer: AnnouncementCheck | undefined;
    await this.owner.checkTickets(this.subject, [{ id, ticket: entry.item.ticket, surface: this.surface }], PRESS_CHECK_MS, (results) => {
      answer = results.find((r) => r.id === id);
      if (answer) this.apply(answer, request);
    });
    const checked = answer;
    if (!checked && this.open) {
      const still = this.entries.find((e) => e.item.id === id);
      if (still && still.applied < request && !still.uncertain) {
        still.uncertain = true;
        this.changed();
      }
    }
    if (!this.open || this.acted || this.shown !== id || this.owner.subjectNow !== this.subject || !checked || checked.state !== 'visible' || !checked.item) return null;
    // The action comes from the entry as the screen holds it now: a newer check that took the button off, changed its target or
    // made the announcement uncertain has already been applied, and this older answer must not open what it said.
    const current = this.entries.find((e) => e.item.id === id);
    if (!current || current.uncertain || !current.checked || current.applied < request) return null;
    const button = buttonAt(current.item, this.owner.serverNow());
    if (!button) return null;
    // The action is taken and the screen closed in one step, before anything is awaited: no second press, no other screen state, gets one.
    this.acted = true;
    const seen = this.entries.map((e) => e.item.id);
    this.dispose();
    await this.owner.click(id, this.surface).catch(() => undefined);
    if (this.surface === 'popup') await this.owner.close(seen, 'popup').catch(() => undefined);
    if (this.owner.subjectNow !== this.subject) return null;
    return { id, kind: button.kind, target: button.target };
  }

  /** Waits until a check decides `id` (confirmed, uncertain or gone), the screen closes, or a round's budget passes. */
  private firstCheck(id: string): Promise<void> {
    return new Promise((resolve) => {
      const decided = () => {
        const entry = this.entries.find((e) => e.item.id === id);
        return !this.open || !entry || entry.checked || entry.uncertain;
      };
      if (decided()) return resolve();
      const done = () => {
        stop();
        clearTimeout(timer);
        this.closeWaiters.delete(done);
        resolve();
      };
      const stop = this.onChange(() => {
        if (decided()) done();
      });
      const timer = setTimeout(done, (60 - this.owner.refreshSeconds) * 1000 + PRESS_CHECK_MS);
      this.closeWaiters.add(done);
    });
  }

  /** Closes the screen; a window closes the pages the player looked at. */
  close(): void {
    if (!this.open) return;
    const seen = this.surface === 'popup' ? this.entries.map((e) => e.item.id) : [];
    this.dispose();
    if (this.surface === 'popup') void this.owner.close(seen, 'popup').catch(() => undefined);
  }

  /** @internal Stops without closing anything (another player came in, the SDK stopped). */
  dispose(): void {
    this.open = false;
    for (const wake of [...this.closeWaiters]) wake();
    this.closeWaiters.clear();
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.owner.screenClosed(this);
  }

  /** @internal */
  start(): void {
    this.schedule(0);
  }

  private schedule(delayMs: number): void {
    if (!this.open) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.round(), delayMs);
    (this.timer as { unref?: () => void }).unref?.();
  }

  /** One refresh round: uncertain ones asked first, all within the round's budget; what stays unanswered turns uncertain. */
  async round(): Promise<void> {
    if (!this.open) return;
    this.roundStarted = Date.now();
    const refresh = this.owner.refreshSeconds;
    if (this.owner.modulesOff) {
      this.schedule(refresh * 1000);
      return;
    }
    const request = (this.requests += 1);
    const order = [...this.entries].sort((a, b) => Number(b.uncertain) - Number(a.uncertain));
    const answered = new Set<string>();
    await this.owner
      .checkTickets(
        this.subject,
        order.map((e) => ({ id: e.item.id, ticket: e.item.ticket, surface: this.surface })),
        (60 - refresh) * 1000,
        (results) => {
          for (const r of results) {
            answered.add(r.id);
            this.apply(r, request);
          }
        },
      )
      .catch(() => undefined);
    let changed = false;
    for (const e of this.entries) {
      if (!answered.has(e.item.id) && e.applied < request && !e.uncertain) {
        e.uncertain = true;
        changed = true;
      }
    }
    if (changed) this.changed();
    // The next round counts from this one's start.
    this.schedule(Math.max(0, this.roundStarted + this.owner.refreshSeconds * 1000 - Date.now()));
  }

  private apply(result: AnnouncementCheck, request: number): void {
    const index = this.entries.findIndex((e) => e.item.id === result.id);
    if (index < 0 || !this.open) return;
    const entry = this.entries[index]!;
    if (request <= entry.applied) return;
    entry.applied = request;
    if (result.state === 'visible' && result.item) {
      entry.item = result.item;
      entry.uncertain = false;
      entry.checked = true;
    } else if (result.state === 'deferred') {
      entry.uncertain = true;
    } else {
      this.entries.splice(index, 1);
      if (this.shown === result.id) this.shown = null;
    }
    this.changed();
  }

  /** @internal The module went off (the screen empties) or on again (checks resume). */
  moduleChanged(on: boolean): void {
    if (!this.open) return;
    if (!on) {
      this.entries.splice(0);
      this.shown = null;
      this.changed();
      return;
    }
    this.schedule(0);
  }

  /** @internal An open section reads the inbox again (the app came back to the foreground). */
  async reload(): Promise<void> {
    if (!this.open || this.surface !== 'inbox') return;
    const fresh = await this.owner.inbox();
    if (!this.open || fresh.stale) return;
    this.fromCopy = false;
    const request = (this.requests += 1);
    this.entries.splice(0, this.entries.length, ...fresh.items.map((item) => ({ item, checked: false, uncertain: false, applied: request })));
    this.schedule(0);
    if (this.shown && !this.entries.some((e) => e.item.id === this.shown)) this.shown = null;
    this.changed();
  }
}
