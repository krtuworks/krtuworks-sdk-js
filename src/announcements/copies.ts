import type { Clock } from '../clock.js';
import { withLock } from '../locks.js';
import type { KrtuStore } from '../store.js';
import { num, text, type Raw } from './parse.js';
import type { AnnouncementSettings } from './types.js';

/** What this device keeps of one player's reads, so an offline launch still has them. */
export interface Copy {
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

/** The settings every player of this device shares: the server's, plus the two limits of one request. */
export interface Shared extends AnnouncementSettings {
  eventsMax: number;
  recentMax: number;
}

export const DEFAULTS: Shared = { openRefreshSeconds: 50, offlineDays: 7, settingsVersion: 0, eventsMax: 30, recentMax: 1000 };

export interface CopiesDeps {
  clientId: string;
  store: KrtuStore;
  clock: Clock;
}

/** The player's kept copy, the shared settings and the tickets the server gave: all that is kept on the device for reads. */
export class AnnouncementCopies {
  private shared: Shared = { ...DEFAULTS };
  private sharedLoaded = false;
  private readonly tickets = new Map<string, Map<string, string>>();

  constructor(private readonly d: CopiesDeps) {}

  copyKey(owner: string): string {
    return `krtu:${this.d.clientId}:announcements:${owner}`;
  }

  queuePrefix(owner: string): string {
    return `${this.copyKey(owner)}:q:`;
  }

  private get sharedKey(): string {
    return `krtu:${this.d.clientId}:announcements-settings`;
  }

  async loadCopy(owner: string): Promise<Copy> {
    const kept = await this.d.store.get<Copy>(this.copyKey(owner));
    return kept ?? { popup: null, inbox: null, unreadCount: 0, nextChangeAt: null, offered: {} };
  }

  /** One read-modify-write of the copy at a time across this device's tabs. */
  async editCopy<T>(owner: string, edit: (copy: Copy) => T | Promise<T>): Promise<T> {
    return withLock(`${this.copyKey(owner)}:lock`, async () => {
      const copy = await this.loadCopy(owner);
      const out = await edit(copy);
      await this.d.store.set(this.copyKey(owner), copy);
      return out;
    });
  }

  /** The next request number of `owner`'s reads on this device (see Copy.seq). */
  async nextSeq(owner: string): Promise<number> {
    return this.editCopy(owner, (copy) => {
      copy.seq = (copy.seq ?? 0) + 1;
      return copy.seq;
    });
  }

  nowSeconds(): number {
    return Math.floor(this.d.clock.serverNow() / 1000);
  }

  // ── The shared settings ────────────────────────────────────────────────────

  async loadShared(): Promise<void> {
    if (this.sharedLoaded) return;
    this.sharedLoaded = true;
    const kept = await this.d.store.get<Shared>(this.sharedKey);
    if (kept && kept.settingsVersion >= this.shared.settingsVersion) this.shared = { ...DEFAULTS, ...kept };
  }

  get current(): Readonly<Shared> {
    return this.shared;
  }

  /** The shared settings in force: a larger `settingsVersion` only (answers may arrive out of order). */
  get settings(): AnnouncementSettings {
    const { openRefreshSeconds, offlineDays, settingsVersion } = this.shared;
    return { openRefreshSeconds, offlineDays, settingsVersion };
  }

  async takeSettings(json: Raw): Promise<void> {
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
  async saveShared(change: (stored: Shared) => void): Promise<void> {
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

  // ── Tickets ────────────────────────────────────────────────────────────────

  remember(owner: string, items: Array<{ id: string; ticket: string }>): void {
    let map = this.tickets.get(owner);
    if (!map) this.tickets.set(owner, (map = new Map()));
    for (const item of items) map.set(item.id, item.ticket);
  }

  async ticketOf(owner: string, id: string): Promise<string | null> {
    const known = this.tickets.get(owner)?.get(id);
    if (known) return known;
    const copy = await this.loadCopy(owner);
    const raw = [...(copy.popup?.pages ?? []), ...(copy.inbox?.items ?? [])].find((r) => r.id === id);
    return raw ? text(raw.ticket) || null : null;
  }

  // ── Owners ─────────────────────────────────────────────────────────────────

  /** This device's record is the device's: a merged account's entries hold pages back for the player too. */
  async moveOffered(from: string, to: string): Promise<void> {
    const old = await this.d.store.get<Copy>(this.copyKey(from));
    if (!old) return;
    await this.editCopy(to, (copy) => {
      for (const [id, at] of Object.entries(old.offered)) copy.offered[id] = Math.max(copy.offered[id] ?? 0, at);
    });
    await this.d.store.delete(this.copyKey(from));
  }

  async dropCopy(owner: string): Promise<void> {
    await this.d.store.delete(this.copyKey(owner));
  }
}
