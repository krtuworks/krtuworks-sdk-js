import type { Api } from '../api.js';
import { KrtuworksError } from '../errors.js';
import { uuidV7 } from '../ids.js';
import { withLock } from '../locks.js';
import { Refusals } from '../refusals.js';
import type { KrtuStore } from '../store.js';
import type { AnnouncementCopies } from './copies.js';
import type { AnnouncementModule, ModuleTicket } from './module.js';
import { list, text, type Raw } from './parse.js';
import { DEFERRED_WAIT_MS } from './timing.js';
import type { AnnouncementsFlushResult, AnnouncementSurface } from './types.js';
import { eachOf } from '../playerData.js';

/** The ids of the events a player made: the server's answers name them. */
export type EventType = 'offered' | 'seen' | 'click' | 'close';

export interface QueuedEvent {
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

export const QUEUE_MAX = 100;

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
export function sameKind(a: QueuedEvent, b: Omit<QueuedEvent, 'entryId' | 'owner' | 'madeMs' | 'deferredUntil' | 'mergedFrom' | 'unknownRetried'>): boolean {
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

export const byMade = (a: QueuedEvent, b: QueuedEvent): number => a.madeMs - b.madeMs || (a.entryId < b.entryId ? -1 : a.entryId > b.entryId ? 1 : 0);

/** What the queue and its sender need from the rest of the module. */
export interface EventsDeps {
  platform: string;
  build: string;
  store: KrtuStore;
  api: Api;
  copies: AnnouncementCopies;
  module: Pick<AnnouncementModule, 'ticket' | 'applies' | 'off'>;
  subject: () => string | null;
  session: () => string | null;
  locale: () => string | undefined;
  /** The player's statistics choice as this device knows it, and its version. */
  consent: () => { statsAllowed: boolean; consentVersion: number | null };
  /** Asks for a send soon (the client's own flush). */
  sendSoon: () => void;
  /** Sends the queues now (the deferred timer). */
  sendNow: () => void;
  /** The server's unread count was taken: the badge follows. */
  unreadTaken: (owner: string, count: number) => void;
  stopped: () => boolean;
  log: (message: string) => void;
}

/** One request of events: its pieces go one at a time. */
type Reply = { kind: 'answer'; json: Raw } | { kind: 'stop'; stoppedBy: string } | { kind: 'again' };

/** The events a player made, kept on the device in order, and their sending. */
export class AnnouncementEvents {
  private lastMade = 0;
  private backoffUntil = 0;
  private wakeTimer: ReturnType<typeof setTimeout> | null = null;
  private flushing: Promise<AnnouncementsFlushResult> | null = null;
  private readonly isolation = new Refusals(100);

  constructor(private readonly d: EventsDeps) {}

  // ── The queue ──────────────────────────────────────────────────────────────

  async entries(owner: string): Promise<QueuedEvent[]> {
    const prefix = this.d.copies.queuePrefix(owner);
    const out: QueuedEvent[] = [];
    for (const key of await this.d.store.keys(prefix)) {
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

  /** Whether a deferred event of the signed-in player is due at `now`. */
  async anyDue(now: number): Promise<boolean> {
    const owner = this.d.subject();
    if (!owner) return false;
    return (await this.entries(owner)).some((e) => e.deferredUntil !== null && e.deferredUntil <= now);
  }

  /** Keeps one event (or joins it to the same one waiting); the send follows soon. */
  async enqueue(owner: string, id: string, type: EventType, surface: AnnouncementSurface, impressionId: string, at: number, seenAt: number | null): Promise<void> {
    const ticket = await this.d.copies.ticketOf(owner, id);
    if (!ticket) {
      this.d.log(`announcements: ${type} of ${id} not kept: the SDK has no ticket for it`);
      return;
    }
    const prefix = this.d.copies.queuePrefix(owner);
    const { statsAllowed, consentVersion } = this.d.consent();
    const event = { id, ticket, type, surface, impressionId, at, seenAt, statsAllowed, consentVersion, platform: this.d.platform, build: this.d.build };
    await withLock(`${prefix}lock`, async () => {
      const entries = await this.entries(owner);
      const same = entries.find((e) => sameKind(e, event));
      if (same) {
        if (type === 'seen' && at < same.at) await this.d.store.set(prefix + same.entryId, { ...same, at });
        return;
      }
      if (entries.length >= QUEUE_MAX) {
        const lose = droppable(entries);
        if (!lose) {
          this.d.log(`announcements: the event queue is full of closes and clicks; ${type} of ${id} was not kept`);
          return;
        }
        await this.d.store.delete(prefix + lose.entryId);
      }
      // Strictly growing on this device: two events of one millisecond keep the order they were made in.
      this.lastMade = Math.max(Date.now(), this.lastMade + 1);
      const entry: QueuedEvent = { entryId: uuidV7(), owner, madeMs: this.lastMade, deferredUntil: null, ...event };
      await this.d.store.set(prefix + entry.entryId, entry);
    });
    this.d.sendSoon();
  }

  /**
   * A merged account's queue moves to the player it was merged into (its tickets still hold there). The move
   * can be cut and run again: an entry the target holds already is not added twice; the source goes last.
   * Closes and clicks are never dropped by it, so the queue may hold more than 100 until they are sent.
   */
  async move(from: string, to: string): Promise<void> {
    const [a, b] = [from, to].sort();
    const fromPrefix = this.d.copies.queuePrefix(from);
    const toPrefix = this.d.copies.queuePrefix(to);
    await withLock(`${this.d.copies.queuePrefix(a!)}lock`, () =>
      withLock(`${this.d.copies.queuePrefix(b!)}lock`, async () => {
        const source = await this.entries(from);
        if (!source.length) return;
        const held = new Set((await this.entries(to)).map((e) => e.entryId));
        for (const e of source) if (!held.has(e.entryId)) await this.d.store.set(toPrefix + e.entryId, { ...e, owner: to, mergedFrom: e.mergedFrom ?? from });
        let all = await this.entries(to);
        while (all.length > QUEUE_MAX) {
          const lose = droppable(all);
          if (!lose) break;
          await this.d.store.delete(toPrefix + lose.entryId);
          all = all.filter((e) => e.entryId !== lose.entryId);
        }
        for (const e of source) await this.d.store.delete(fromPrefix + e.entryId);
      }),
    );
  }

  async drop(owner: string): Promise<void> {
    await eachOf(await this.d.store.keys(this.d.copies.queuePrefix(owner)), (key) => this.d.store.delete(key));
  }

  // ── Sending ────────────────────────────────────────────────────────────────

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
    if (!owner || this.d.stopped()) return { sent: 0, stoppedBy: null };
    await this.d.copies.loadShared();
    const result = await withLock(`${this.d.copies.queuePrefix(owner)}send`, () => this.sendFor(owner));
    await this.wakeLater(owner);
    return result;
  }

  private async sendFor(owner: string): Promise<AnnouncementsFlushResult> {
    let sent = 0;
    // An entry is sent once per flush: one the server left unanswered waits for the next.
    const answered = new Set<string>();
    for (;;) {
      if (Date.now() < this.backoffUntil) return { sent, stoppedBy: 'events_rate_limited' };
      const piece = await this.nextPiece(owner, answered);
      if (!piece.length) return { sent, stoppedBy: null };
      const body = this.bodyOf(piece);
      const ticket = this.d.module.ticket();
      const seq = await this.d.copies.nextSeq(owner);
      const reply = await this.post(owner, body, piece, answered);
      if (reply.kind === 'stop') return { sent, stoppedBy: reply.stoppedBy };
      if (reply.kind === 'again') continue;
      this.isolation.served(piece.map((e) => e.entryId));
      sent += await this.applyStatuses(owner, piece, reply.json, answered);
      await this.takeUnread(owner, reply.json, ticket, seq);
    }
  }

  /** The next entries to send: ready ones of the first one's platform and build, at most `eventsMax`. */
  private async nextPiece(owner: string, answered: Set<string>): Promise<QueuedEvent[]> {
    const now = Date.now();
    const waiting = (await this.entries(owner)).filter((e) => !answered.has(e.entryId) && (e.deferredUntil === null || e.deferredUntil <= now));
    // What the server refused alone goes after the rest.
    const ready = [...waiting.filter((e) => !this.isolation.suspected(e.entryId)), ...waiting.filter((e) => this.isolation.suspected(e.entryId))];
    const first = ready[0];
    if (!first) return [];
    return ready.filter((e) => e.platform === first.platform && e.build === first.build).slice(0, Math.min(this.d.copies.current.eventsMax, this.isolation.limit));
  }

  private bodyOf(piece: readonly QueuedEvent[]): Raw {
    const first = piece[0]!;
    const locale = this.d.locale();
    const session = this.d.session();
    return {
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
    };
  }

  private async post(owner: string, body: Raw, piece: readonly QueuedEvent[], answered: Set<string>): Promise<Reply> {
    try {
      const answer = await this.d.api.player('/v1/me/announcements/events', { method: 'POST', owner, json: body });
      return { kind: 'answer', json: (answer.json ?? {}) as Raw };
    } catch (err) {
      return this.refused(owner, piece, err, answered);
    }
  }

  /** What a refused request means for the queue: stop, send again in smaller pieces, or drop the piece. */
  private async refused(owner: string, piece: readonly QueuedEvent[], err: unknown, answered: Set<string>): Promise<Reply> {
    if (!(err instanceof KrtuworksError)) return { kind: 'stop', stoppedBy: 'error' };
    if (err.code === 'too_many_events' && typeof err.details.eventsMax === 'number' && err.details.eventsMax >= 1) {
      const size = Math.floor(err.details.eventsMax);
      // Only the piece size moves: the settings' version and values stay what the stored record holds.
      await this.d.copies.saveShared((stored) => {
        stored.eventsMax = size;
      });
      return { kind: 'again' };
    }
    if (err.status === 429) {
      this.backoffUntil = Date.now() + Math.max(1, err.retryAfter ?? 60) * 1000;
      return { kind: 'stop', stoppedBy: err.code };
    }
    if (err.status === 500 && !err.authLayer) {
      // An error of the server's own: send fewer at once, what it refused alone after the others, and give that up only when it keeps taking others.
      const verdict = this.isolation.refused(piece.map((e) => e.entryId));
      if (verdict === 'give_up') {
        this.d.log(`announcements: an event refused again and again (${err.code}) and dropped`);
        await this.d.store.delete(this.d.copies.queuePrefix(owner) + piece[0]!.entryId);
        return { kind: 'again' };
      }
      if (verdict === 'split') return { kind: 'again' };
      if (verdict === 'park') {
        for (const e of piece) answered.add(e.entryId);
        return { kind: 'again' };
      }
    }
    if (err.keepsQueued || err.code === 'account_deleted') return { kind: 'stop', stoppedBy: err.code };
    // The piece itself was refused (a malformed body): it would block every send after it.
    this.d.log(`announcements: ${piece.length} events refused (${err.code}) and dropped`);
    for (const e of piece) await this.d.store.delete(this.d.copies.queuePrefix(owner) + e.entryId);
    return { kind: 'again' };
  }

  /** Final answers leave the queue, `deferred` waits, a moved entry's first `unknown` is tried once more. Returns how many were taken. */
  private async applyStatuses(owner: string, piece: readonly QueuedEvent[], json: Raw, answered: Set<string>): Promise<number> {
    const prefix = this.d.copies.queuePrefix(owner);
    const statusOf = new Map(list(json.results).map((r) => [text(r.entryId), text(r.status)]));
    let sent = 0;
    for (const e of piece) {
      answered.add(e.entryId);
      const status = statusOf.get(e.entryId);
      if (status === 'unknown' && e.mergedFrom && !e.unknownRetried) {
        // Moved from a merged account: the server may not have followed the merge yet. Tried once more later.
        await this.d.store.set(prefix + e.entryId, { ...e, unknownRetried: true, deferredUntil: Date.now() + DEFERRED_WAIT_MS });
      } else if (status === 'ok' || status === 'duplicate' || status === 'unknown' || status === 'closed') {
        await this.d.store.delete(prefix + e.entryId);
        if (status === 'ok') sent += 1;
      } else if (status === 'deferred') {
        await this.d.store.set(prefix + e.entryId, { ...e, deferredUntil: Date.now() + DEFERRED_WAIT_MS });
      }
    }
    return sent;
  }

  private async takeUnread(owner: string, json: Raw, ticket: ModuleTicket, seq: number): Promise<void> {
    if (typeof json.unreadCount !== 'number' || !this.d.module.applies(ticket, 'on') || this.d.module.off) return;
    const count = json.unreadCount;
    const taken = await this.d.copies.editCopy(owner, (copy) => {
      if (seq <= (copy.unreadSeq ?? 0)) return false;
      copy.unreadSeq = seq;
      copy.unreadCount = count;
      return true;
    });
    if (taken) this.d.unreadTaken(owner, count);
  }

  /** One timer at the earliest moment a deferred event or the rate limit's wait ends: the queue goes then by itself. */
  private async wakeLater(owner: string): Promise<void> {
    if (this.d.stopped()) return;
    const times = (await this.entries(owner)).map((e) => e.deferredUntil).filter((t): t is number => t !== null);
    if (this.backoffUntil > Date.now()) times.push(this.backoffUntil);
    this.stopTimer();
    if (!times.length) return;
    const wait = Math.max(0, Math.min(...times) - Date.now());
    this.wakeTimer = setTimeout(() => {
      this.wakeTimer = null;
      this.d.sendNow();
    }, wait);
    (this.wakeTimer as { unref?: () => void }).unref?.();
  }

  stopTimer(): void {
    if (this.wakeTimer) clearTimeout(this.wakeTimer);
    this.wakeTimer = null;
  }
}
