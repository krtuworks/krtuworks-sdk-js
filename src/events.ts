import type { Api } from './api.js';
import type { Clock } from './clock.js';
import type { ResolvedOptions } from './config.js';
import { KrtuworksError, WAITING_BACKOFF_MS, isKrtuworksError } from './errors.js';
import { uuidV7 } from './ids.js';
import { withLock } from './locks.js';
import { ANONYMOUS, allOf } from './playerData.js';
import { acceptedBatch, isolateFailure } from './events/isolation.js';
import { EventLog, sizeOf } from './events/log.js';
import type { KrtuStore } from './store.js';

/** The server's refusal while the app does not ship on this platform yet: the events wait for the platform to be added. */
const PLATFORM_NOT_REGISTERED = 'platform_not_registered';

export interface TrackOptions {
  position?: EventPosition;
  /** The version of the app's own schema (or of its extension of a family). */
  schemaVersion?: number;
}

export interface EventPosition {
  space: 'world' | 'screen';
  area: string;
  x: number;
  y: number;
  z?: number;
}

/** An event as `/v1/events` takes it. */
export interface WireEvent {
  id: string;
  type: string;
  createdAt: string;
  launchId: string;
  monotonicMs: number;
  serverOffsetMs?: number;
  sessionId?: string;
  build?: string;
  schemaVersion?: number;
  position?: EventPosition;
  data?: Record<string, unknown>;
}

/** A batch frozen before its first send: the same id always carries the same platform, build and events. */
export interface FrozenBatch {
  batchId: string;
  platform: string;
  build: string;
  events: WireEvent[];
  /** How many times in a row the server refused it with an error of its own. */
  failures?: number;
}

export interface QueueState {
  pending: WireEvent[];
  batch: FrozenBatch | null;
  /** Events dropped here (queue full, too old, refused); the count is reported once with an error event. */
  dropped: number;
  reported: number;
  /** After the server refused a batch for good: the most events the next batches carry, while the one it chokes on is looked for. */
  limit?: number;
  /** Events refused alone with a server error, by id: how often, and when last. */
  suspects?: Record<string, { fails: number; at: number }>;
  /** When the server last answered a batch of this queue. */
  okAt?: number;
}

const MAX_EVENTS = 50_000;
const MAX_BYTES = 20 * 1024 * 1024;
const MAX_AGE_MS = 30 * 86_400_000;
const BATCH_EVENTS = 500;
/** The server reads at most 256 KB as sent; batches are built well under it and halved when gzip still overshoots. */
const SENT_LIMIT = 250 * 1024;
const RAW_LIMIT_GZIP = 1_500_000;

/** The queue's own record keeps at most this many events in front; a larger legacy one is moved into stored records. */
const HEAD_MAX = BATCH_EVENTS * 4;
/** Room the queue's own record (a head and a frozen batch) can take beyond the written records: the exact limit check starts this close. */
const SLACK_EVENTS = BATCH_EVENTS * 8;
const SLACK_BYTES = RAW_LIMIT_GZIP * 4;
/** A queue over its limit is cut to this share of it, so the cut is not paid again at the next write. */
const CUT_TO = 0.95;

const encoder = new TextEncoder();

async function gzip(text: string): Promise<Uint8Array | null> {
  if (typeof CompressionStream === 'undefined') return null;
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export interface EventQueueContext {
  opts: ResolvedOptions;
  store: KrtuStore;
  clock: Clock;
  api: Api;
  /** Who the events are sent as now (null: nobody signed in). */
  subject: () => string | null;
}

export interface FlushResult {
  sent: number;
  rejected: Array<{ id: string; code: string }>;
  /** Why the queue stopped early (network_error, switched_off …), null when it emptied. */
  stoppedBy: string | null;
}

/**
 * Telemetry events: every event is made with its id and
 * bound to the player it is about (`anon` before any account; that queue goes to the first player).
 * Queued events are written to the store before they are sent, one stored record per write (see events/log.ts), so a
 * write costs what it adds and a crash or a second tab never loses or rewrites the rest; a batch is frozen before its first send
 * and sent again unchanged after a failure; each event's answer is read on its own: accepted, duplicate
 * and rejected leave the queue, retry goes back with its id into a new batch.
 */
export class EventQueue {
  private buffer: Array<{ owner: string; event: WireEvent }> = [];
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private notBefore = 0;
  private backoffMs = 0;
  /** Owners whose record from an older SDK version was looked at in this process. */
  private readonly adopted = new Set<string>();
  private lastChunkMs = 0;
  private lastStamp = 0;

  constructor(private readonly ctx: EventQueueContext) {}

  private key(owner: string): string {
    return `krtu:${this.ctx.opts.clientId}:events:${owner}`;
  }

  private lock(owner: string): string {
    return `krtu:${this.ctx.opts.clientId}:events:${owner}`;
  }

  /** A time that is later than every one this queue stamped before, even inside one millisecond: "after" in the isolation rules means after. */
  private stamp(): number {
    this.lastStamp = Math.max(Date.now(), this.lastStamp + 1);
    return this.lastStamp;
  }

  /** Sorts after every id this queue made before, even inside one millisecond. */
  private chunkId(): string {
    this.lastChunkMs = Math.max(Date.now(), this.lastChunkMs + 1);
    return uuidV7(this.lastChunkMs);
  }

  private log(owner: string): EventLog {
    return new EventLog(this.ctx.store, this.key(owner));
  }

  /** The queue's own record: the frozen batch, the counts, and the events in front of the stored records. */
  private async load(owner: string): Promise<QueueState> {
    return (await this.ctx.store.get<QueueState>(this.key(owner))) ?? { pending: [], batch: null, dropped: 0, reported: 0 };
  }

  /** The whole queue in one state (the events in front and every stored record, in order): for the rare moves, not the hot paths. */
  private async loadAll(owner: string): Promise<QueueState> {
    const state = await this.load(owner);
    const log = this.log(owner);
    const rest = await log.readAll(await log.list());
    const seen = new Set(state.pending.map((e) => e.id));
    state.pending.push(...rest.filter((e) => !seen.has(e.id)));
    return state;
  }

  private async save(owner: string, state: QueueState): Promise<void> {
    const bare = !state.pending.length && !state.batch && state.dropped === state.reported;
    // The isolation memory of a queue that still holds stored records is kept with them.
    const keeps = bare && (state.limit !== undefined || Object.keys(state.suspects ?? {}).length > 0) && (await this.log(owner).list()).length > 0;
    if (bare && !keeps) await this.ctx.store.delete(this.key(owner));
    else await this.ctx.store.set(this.key(owner), state);
  }

  /** Removes everything of `owner`'s queue. */
  private async erase(owner: string): Promise<void> {
    const log = this.log(owner);
    await allOf([() => this.ctx.store.delete(this.key(owner)), async () => log.remove(await log.list())]);
  }

  /** Makes an event now, for whoever plays now. Kept in memory for a moment, then written to the store. */
  add(event: Omit<WireEvent, 'id' | 'createdAt' | 'launchId' | 'monotonicMs' | 'serverOffsetMs'>): WireEvent {
    const made: WireEvent = {
      id: uuidV7(),
      createdAt: new Date().toISOString(),
      launchId: this.ctx.clock.launchId,
      monotonicMs: this.ctx.clock.monotonicMs(),
      ...(this.ctx.clock.serverOffsetMs !== null ? { serverOffsetMs: Math.round(this.ctx.clock.serverOffsetMs) } : {}),
      ...event,
    };
    this.buffer.push({ owner: this.ctx.subject() ?? ANONYMOUS, event: made });
    this.persistTimer ??= setTimeout(() => {
      this.persistTimer = null;
      void this.persist().catch(() => undefined);
    }, 1000);
    return made;
  }

  /** Writes the events made since the last write; drops the oldest when the queue is full or too old. */
  async persist(): Promise<void> {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    const taken = this.buffer;
    this.buffer = [];
    const byOwner = new Map<string, WireEvent[]>();
    for (const { owner, event } of taken) byOwner.set(owner, [...(byOwner.get(owner) ?? []), event]);
    const written = new Set<string>();
    try {
      for (const [owner, events] of byOwner) {
        await withLock(this.lock(owner), async () => {
          const log = this.log(owner);
          await log.append(events, this.chunkId());
          // Housekeeping after the events are safe: a failure here must not put them back in memory to be written twice.
          await this.keepUp(owner, log).catch(() => undefined);
        });
        written.add(owner);
      }
    } catch (err) {
      // A write the store refused (full, blocked) leaves the events in memory for the next try.
      this.buffer = [...taken.filter((b) => !written.has(b.owner)), ...this.buffer];
      throw err;
    }
  }

  /** After a write: looks at an older version's record once, merges small records, and cuts the queue when it nears its limit. */
  private async keepUp(owner: string, log: EventLog): Promise<void> {
    if (!this.adopted.has(owner)) {
      const state = await this.load(owner);
      const dropped = state.dropped;
      this.trim(state);
      const spilled = await this.spill(state, log);
      if (spilled || state.dropped !== dropped) await this.save(owner, state);
      this.adopted.add(owner);
    }
    await log.compact();
    const chunks = await log.list();
    const count = chunks.reduce((n, c) => n + c.count, 0);
    const bytes = chunks.reduce((n, c) => n + c.bytes, 0);
    if (count + SLACK_EVENTS <= MAX_EVENTS && bytes + SLACK_BYTES <= MAX_BYTES) return;
    await this.shed(owner, log, chunks);
  }

  /** Moves the events in front of the queue beyond what a batch takes into stored records placed before the others. */
  private async spill(state: QueueState, log: EventLog): Promise<boolean> {
    if (state.pending.length <= HEAD_MAX) return false;
    await log.prepend(state.pending.slice(BATCH_EVENTS), 0);
    state.pending = state.pending.slice(0, BATCH_EVENTS);
    return true;
  }

  /** Cuts the oldest events when the whole queue is over its limit, down to a little under it. */
  private async shed(owner: string, log: EventLog, chunks: Awaited<ReturnType<EventLog['list']>>): Promise<void> {
    const state = await this.load(owner);
    const framed = [...state.pending, ...(state.batch?.events ?? [])];
    const count = framed.length + chunks.reduce((n, c) => n + c.count, 0);
    const bytes = framed.reduce((n, e) => n + sizeOf(e), 0) + chunks.reduce((n, c) => n + c.bytes, 0);
    if (count <= MAX_EVENTS && bytes <= MAX_BYTES) return;
    let needEvents = Math.max(0, count - Math.floor(MAX_EVENTS * CUT_TO));
    let needBytes = Math.max(0, bytes - Math.floor(MAX_BYTES * CUT_TO));
    let cut = 0;
    let dropped = 0;
    while (cut < state.pending.length && (needEvents > 0 || needBytes > 0)) {
      needEvents -= 1;
      needBytes -= sizeOf(state.pending[cut]!);
      cut += 1;
      dropped += 1;
    }
    state.pending = state.pending.slice(cut);
    for (const chunk of chunks) {
      if (needEvents <= 0 && needBytes <= 0) break;
      if ((needEvents <= 0 || chunk.count <= needEvents) && (needBytes <= 0 || chunk.bytes <= needBytes)) {
        await log.remove([chunk]);
        needEvents -= chunk.count;
        needBytes -= chunk.bytes;
        dropped += chunk.count;
        continue;
      }
      const taken = await log.consume([chunk], (event) => {
        if (needEvents <= 0 && needBytes <= 0) return 'stop';
        needEvents -= 1;
        needBytes -= sizeOf(event);
        return 'drop';
      });
      await taken.commit();
      dropped += taken.dropped;
      break;
    }
    state.dropped += dropped;
    await this.save(owner, state);
  }

  private trim(state: QueueState): void {
    // An event's age is read on the server's clock: its own stamp is the device's, moved by the offset known when it was made (or now).
    const oldest = this.ctx.clock.serverNow() - MAX_AGE_MS;
    const before = state.pending.length;
    state.pending = state.pending.filter((e) => Date.parse(e.createdAt) + (e.serverOffsetMs ?? this.ctx.clock.serverOffsetMs ?? 0) >= oldest);
    let bytes = state.pending.reduce((n, e) => n + sizeOf(e), 0) + (state.batch?.events.reduce((n, e) => n + sizeOf(e), 0) ?? 0);
    let count = state.pending.length + (state.batch?.events.length ?? 0);
    let cut = 0;
    while (state.pending.length > cut && (count > MAX_EVENTS || bytes > MAX_BYTES)) {
      bytes -= sizeOf(state.pending[cut]!);
      count -= 1;
      cut += 1;
    }
    state.pending = state.pending.slice(cut);
    state.dropped += before - state.pending.length;
  }

  /** Events waiting for `owner` (written and not yet written). */
  async size(owner: string): Promise<number> {
    const state = await this.load(owner);
    const stored = (await this.log(owner).list()).reduce((n, c) => n + c.count, 0);
    return state.pending.length + (state.batch?.events.length ?? 0) + stored + this.buffer.filter((b) => b.owner === owner).length;
  }

  /**
   * Moves `from`'s queue to `to`: the events made before any account go to the first player; a merged
   * account's go to the one it went into (the server counts each event once by its id, and a batch it
   * took under the old account answers the same under the new one).
   */
  async move(from: string, to: string): Promise<void> {
    if (from === to) return;
    await this.persist();
    const [first, second] = from < to ? [from, to] : [to, from];
    await withLock(this.lock(first), () =>
      withLock(this.lock(second), async () => {
        const source = await this.loadAll(from);
        if (!source.pending.length && !source.batch && source.dropped === source.reported) return;
        // The dropped count leaves the source before it reaches the target: a move cut short between
        // the writes loses it rather than says it twice.
        const unsaid = source.dropped - source.reported;
        if (unsaid > 0) {
          const own = await this.load(from);
          own.reported = own.dropped;
          await this.save(from, own);
        }
        const target = await this.loadAll(to);
        // A move run again after it was cut short brings events the target holds already: they go once.
        const held = new Set([...target.pending, ...(target.batch?.events ?? [])].map((e) => e.id));
        if (source.batch && source.batch.batchId !== target.batch?.batchId) {
          if (target.batch) target.pending.unshift(...source.batch.events.filter((e) => !held.has(e.id)));
          else target.batch = source.batch;
        }
        target.pending.push(...source.pending.filter((e) => !held.has(e.id)));
        target.dropped += Math.max(0, unsaid);
        this.trim(target);
        await this.save(to, target);
        // What the target held in stored records is now in front of its queue, so those records go.
        const targetLog = this.log(to);
        await targetLog.remove(await targetLog.list());
        await this.erase(from);
      }),
    );
  }

  /**
   * Takes the oldest events (in front of the queue, then the stored records) into a new batch. The stored records are
   * changed only by `commit`, after the caller has kept the batch, so a crash in between sends an event twice at worst.
   */
  private async freeze(state: QueueState, log: EventLog, limit: number): Promise<{ batch: FrozenBatch | null; commit: () => Promise<void> }> {
    await this.spill(state, log);
    const gzipOk = typeof CompressionStream !== 'undefined';
    const raw = gzipOk ? RAW_LIMIT_GZIP : SENT_LIMIT;
    const oldest = this.ctx.clock.serverNow() - MAX_AGE_MS;
    const events: WireEvent[] = [];
    let bytes = 0;
    const decide = (e: WireEvent): 'take' | 'drop' | 'stop' => {
      if (Date.parse(e.createdAt) + (e.serverOffsetMs ?? this.ctx.clock.serverOffsetMs ?? 0) < oldest) return 'drop';
      const size = sizeOf(e) + 1;
      if (events.length >= limit || (events.length > 0 && bytes + size > raw)) return 'stop';
      events.push(e);
      bytes += size;
      return 'take';
    };
    let used = 0;
    let stopped = false;
    for (const e of state.pending) {
      const verdict = decide(e);
      if (verdict === 'stop') {
        stopped = true;
        break;
      }
      if (verdict === 'drop') state.dropped += 1;
      used += 1;
    }
    state.pending = state.pending.slice(used);
    let commit = async (): Promise<void> => undefined;
    if (!stopped) {
      const read = await log.consume(await log.list(), (e) => {
        const verdict = decide(e);
        if (verdict === 'drop') state.dropped += 1;
        return verdict;
      });
      commit = read.commit;
    }
    const batch = events.length ? { batchId: uuidV7(), platform: this.ctx.opts.platform, build: this.ctx.opts.build, events } : null;
    return { batch, commit };
  }

  /** The dropped-events count, said once as an SDK error event (if the app keeps errors). */
  private droppedNotice(state: QueueState, errorsOn: boolean): WireEvent | null {
    const unsaid = state.dropped - state.reported;
    if (unsaid <= 0) return null;
    state.reported = state.dropped;
    if (!errorsOn) return null;
    return {
      id: uuidV7(),
      type: 'error',
      createdAt: new Date().toISOString(),
      launchId: this.ctx.clock.launchId,
      monotonicMs: this.ctx.clock.monotonicMs(),
      data: { kind: 'other', message: `${unsaid} events were dropped on this device: the queue was full, too old or refused for good`, fingerprint: 'sdk.events_dropped', handled: true },
    };
  }

  /**
   * Sends the signed-in player's queue, batch by batch, until it is empty or a send fails (the frozen
   * batch then waits, unchanged, for the next flush).
   */
  async flush(options: { errorsOn: boolean; maxBatches?: number } = { errorsOn: true }): Promise<FlushResult> {
    await this.persist();
    const owner = this.ctx.subject();
    const result: FlushResult = { sent: 0, rejected: [], stoppedBy: null };
    if (!owner) return { ...result, stoppedBy: 'signed_out' };
    if (Date.now() < this.notBefore) return { ...result, stoppedBy: 'waiting' };
    let limit = BATCH_EVENTS;
    for (let round = 0; round < (options.maxBatches ?? 20); round += 1) {
      const batch = await withLock(this.lock(owner), async () => {
        const state = await this.load(owner);
        if (state.batch) return state.batch;
        const log = this.log(owner);
        const notice = this.droppedNotice(state, options.errorsOn);
        if (notice) await log.append([notice], this.chunkId());
        const frozen = await this.freeze(state, log, Math.min(limit, state.limit ?? limit));
        state.batch = frozen.batch;
        await this.save(owner, state);
        await frozen.commit();
        return state.batch;
      });
      if (!batch) return result;
      const outcome = await this.sendBatch(owner, batch, result);
      if (outcome === 'split') {
        limit = Math.max(1, Math.floor(batch.events.length / 2));
        continue;
      }
      if (outcome !== 'done') {
        result.stoppedBy = outcome;
        return result;
      }
      limit = BATCH_EVENTS;
    }
    return result;
  }

  private async sendBatch(owner: string, batch: FrozenBatch, result: FlushResult): Promise<'done' | 'split' | string> {
    const text = JSON.stringify({
      batchId: batch.batchId,
      platform: batch.platform,
      build: batch.build,
      sentAt: new Date().toISOString(),
      launchId: this.ctx.clock.launchId,
      monotonicMs: this.ctx.clock.monotonicMs(),
      events: batch.events,
    });
    const zipped = await gzip(text);
    const body = zipped ?? encoder.encode(text);
    if (body.length > 256 * 1024 && batch.events.length > 1) {
      await this.unfreeze(owner, batch);
      return 'split';
    }
    let answer;
    try {
      answer = await this.ctx.api.player('/v1/events', {
        method: 'POST',
        body: body as BodyInit,
        headers: { 'content-type': 'application/json', ...(zipped ? { 'content-encoding': 'gzip' } : {}) },
        owner,
      });
    } catch (err) {
      return this.failed(owner, batch, err);
    }
    this.backoffMs = 0;
    const json = answer.json ?? {};
    const retryIds = new Set(((json.retry as Array<{ id: string }>) ?? []).map((r) => r.id));
    const rejected = (json.rejected as Array<{ id: string; code: string }>) ?? [];
    await withLock(this.lock(owner), async () => {
      const state = await this.load(owner);
      if (state.batch?.batchId !== batch.batchId) return;
      state.pending.unshift(...batch.events.filter((e) => retryIds.has(e.id)));
      state.batch = null;
      acceptedBatch(state, batch, this.stamp(), (await this.log(owner).list()).length > 0);
      await this.save(owner, state);
    });
    result.sent += batch.events.length - retryIds.size - rejected.length;
    result.rejected.push(...rejected.map((r) => ({ id: r.id, code: r.code })));
    if (retryIds.size) {
      // `retry` is for now (the app's events of the day, a build cap): wait before the next batch.
      this.notBefore = Date.now() + 60_000;
      return 'retry';
    }
    return 'done';
  }

  /** A batch never taken by the server goes back to the front of the queue (only before any answer said otherwise). */
  private async unfreeze(owner: string, batch: FrozenBatch): Promise<void> {
    await withLock(this.lock(owner), async () => {
      const state = await this.load(owner);
      if (state.batch?.batchId !== batch.batchId) return;
      state.pending.unshift(...batch.events);
      state.batch = null;
      await this.save(owner, state);
    });
  }

  private async failed(owner: string, batch: FrozenBatch, err: unknown): Promise<string> {
    if (!isKrtuworksError(err)) throw err;
    if (err.code === 'payload_too_large' && batch.events.length > 1) {
      await this.unfreeze(owner, batch);
      return 'split';
    }
    if (err.code === 'batch_id_reused') {
      // The id was spent on other events (a store restored from another device): same events, new id.
      await this.unfreeze(owner, batch);
      return 'done';
    }
    if (err.authLayer || err.waiting || err.code === PLATFORM_NOT_REGISTERED) {
      // Not a refusal of this batch (the credentials failed, the refusal can lift, or the app does not ship on this
      // platform yet): it stays, frozen, for later.
      this.backoff(err);
      return err.code;
    }
    if (err.code === 'account_deleted') return err.code;
    if (err.status === 400 || err.status === 413) {
      // The batch itself can never be taken: drop it rather than block every later event.
      await withLock(this.lock(owner), async () => {
        const state = await this.load(owner);
        if (state.batch?.batchId !== batch.batchId) return;
        state.dropped += batch.events.length;
        state.batch = null;
        await this.save(owner, state);
      });
      return err.code;
    }
    if (err.status === 500) {
      // An error of the server's own, not of the network or a busy gateway: after a few in a row the batch is cut to find what it chokes on.
      const outcome = await withLock(this.lock(owner), async () => {
        const state = await this.load(owner);
        const log = this.log(owner);
        const others = state.pending.length > 0 || (await log.list()).length > 0;
        const result = isolateFailure(state, batch, this.stamp(), others);
        // The event refused alone goes behind everything waiting; it is written before the batch that held it is let go.
        if (result === 'behind') await log.append(batch.events, this.chunkId());
        await this.save(owner, state);
        return result;
      });
      if (outcome !== 'retry') return outcome === 'split' || outcome === 'behind' ? 'split' : 'done';
    }
    this.backoff(err);
    return err.code;
  }

  private backoff(err: KrtuworksError): void {
    this.backoffMs = Math.min(300_000, Math.max(5_000, this.backoffMs * 2));
    const wait = err.retryAfter !== null ? err.retryAfter * 1000 : err.waiting || err.code === PLATFORM_NOT_REGISTERED ? WAITING_BACKOFF_MS : this.backoffMs;
    this.notBefore = Date.now() + wait;
  }

  /** The account of `owner` is gone: what waits for it is dropped. */
  async drop(owner: string): Promise<void> {
    this.buffer = this.buffer.filter((b) => b.owner !== owner);
    await withLock(this.lock(owner), () => this.erase(owner));
  }

  /** Lets the next flush try at once (back online, or the player changed). */
  resetBackoff(): void {
    this.notBefore = 0;
    this.backoffMs = 0;
  }
}
