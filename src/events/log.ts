import type { WireEvent } from '../events.js';
import type { KrtuStore } from '../store.js';
import { eachOf } from '../playerData.js';

/** How many chunks of one level are merged into one chunk of the next level. */
export const MERGE_AT = 8;

/** One stored record of waiting events: what its key says (id, level, how many events, how many bytes) is known without reading it. */
export interface Chunk {
  key: string;
  /** Sorts the chunks into the order their events were made; a merged chunk keeps the id of its oldest. */
  id: string;
  level: number;
  count: number;
  bytes: number;
}

const encoder = new TextEncoder();
export const sizeOf = (e: WireEvent): number => encoder.encode(JSON.stringify(e)).length;

/**
 * The waiting events of one queue that were written after the queue's own record, one stored record per write. A write
 * costs what it adds; records of one level are merged {@link MERGE_AT} at a time into one of the next, so each event is
 * rewritten about once per level and the number of records stays small. Callers hold the queue's lock.
 */
export class EventLog {
  constructor(
    private readonly store: KrtuStore,
    private readonly queueKey: string,
  ) {}

  private get prefix(): string {
    return `${this.queueKey}:p:`;
  }

  private keyOf(c: Omit<Chunk, 'key'>): string {
    return `${this.prefix}${c.id}:${c.level}:${c.count}:${c.bytes}`;
  }

  private parse(key: string): Chunk | null {
    const parts = key.slice(this.prefix.length).split(':');
    if (parts.length !== 4) return null;
    const [id, level, count, bytes] = [parts[0]!, Number(parts[1]), Number(parts[2]), Number(parts[3])];
    return Number.isInteger(level) && Number.isInteger(count) && Number.isInteger(bytes) ? { key, id, level, count, bytes } : null;
  }

  /** The records in the order of their events. */
  async list(): Promise<Chunk[]> {
    const chunks = (await this.store.keys(this.prefix)).map((k) => this.parse(k)).filter((c): c is Chunk => c !== null);
    return chunks.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : a.level - b.level));
  }

  /** Writes `events` as one new record after everything waiting. */
  async append(events: WireEvent[], id: string): Promise<void> {
    if (!events.length) return;
    const chunk = { id, level: 0, count: events.length, bytes: events.reduce((n, e) => n + sizeOf(e), 0) };
    await this.store.set(this.keyOf(chunk), events);
  }

  /** Writes `events` as records placed before every other, in order (`first` makes the ids of this call sort among themselves); they start a level up, being old and large. */
  async prepend(events: WireEvent[], first: number): Promise<void> {
    for (let i = 0; i < events.length; i += 500) {
      const part = events.slice(i, i + 500);
      const id = `00000000-${(first + i / 500).toString(16).padStart(4, '0')}-7000-8000-${Date.now().toString(16).padStart(12, '0')}`;
      await this.store.set(this.keyOf({ id, level: 1, count: part.length, bytes: part.reduce((n, e) => n + sizeOf(e), 0) }), part);
    }
  }

  async read(chunk: Chunk): Promise<WireEvent[]> {
    return (await this.store.get<WireEvent[]>(chunk.key)) ?? [];
  }

  async remove(chunks: Chunk[]): Promise<void> {
    await eachOf(chunks, (c) => this.store.delete(c.key));
  }

  /**
   * Reads the events from the front, one record at a time, and asks `decide` about each: `take` gives it to the caller,
   * `drop` discards it (counted), `stop` ends the walk and leaves it and everything after it. Nothing is changed yet:
   * `commit` deletes the records read to their end and rewrites the one left part way, so the caller can store what it
   * took somewhere safe first (a cut-short commit leaves events in both places, and the server counts an id once).
   */
  async consume(chunks: Chunk[], decide: (event: WireEvent) => 'take' | 'drop' | 'stop'): Promise<{ taken: WireEvent[]; dropped: number; commit: () => Promise<void> }> {
    const taken: WireEvent[] = [];
    const steps: Array<() => Promise<void>> = [];
    let dropped = 0;
    for (const chunk of chunks) {
      const events = await this.read(chunk);
      let used = 0;
      let stopped = false;
      for (const event of events) {
        const verdict = decide(event);
        if (verdict === 'stop') {
          stopped = true;
          break;
        }
        if (verdict === 'take') taken.push(event);
        else dropped += 1;
        used += 1;
      }
      if (used === events.length) steps.push(() => this.store.delete(chunk.key));
      else if (used > 0) steps.push(() => this.rewrite(chunk, events.slice(used)));
      if (stopped) break;
    }
    return {
      taken,
      dropped,
      commit: async () => {
        for (const step of steps) await step();
      },
    };
  }

  /** Replaces a record's events (the key says how many there are, so it changes): written first, the old key deleted after. */
  private async rewrite(chunk: Chunk, events: WireEvent[]): Promise<void> {
    const next = { id: chunk.id, level: chunk.level, count: events.length, bytes: events.reduce((n, e) => n + sizeOf(e), 0) };
    await this.store.set(this.keyOf(next), events);
    await this.store.delete(chunk.key);
  }

  /** Merges the oldest {@link MERGE_AT} records of the lowest level that holds that many, until no level does. */
  async compact(): Promise<void> {
    for (;;) {
      const group = mergeGroup(await this.list());
      if (!group.length) return;
      const seen = new Set<string>();
      const events: WireEvent[] = [];
      for (const chunk of group) {
        for (const e of await this.read(chunk)) {
          if (seen.has(e.id)) continue;
          seen.add(e.id);
          events.push(e);
        }
      }
      const merged = { id: group[0]!.id, level: group[0]!.level + 1, count: events.length, bytes: group.reduce((n, c) => n + c.bytes, 0) };
      await this.store.set(this.keyOf(merged), events);
      await this.remove(group.filter((c) => this.keyOf(c) !== this.keyOf(merged)));
    }
  }

  /** Every event of every record, in order, each id once (a record written twice by a cut-short rewrite counts once). */
  async readAll(chunks: Chunk[]): Promise<WireEvent[]> {
    const seen = new Set<string>();
    const events: WireEvent[] = [];
    for (const chunk of chunks) {
      for (const e of await this.read(chunk)) {
        if (seen.has(e.id)) continue;
        seen.add(e.id);
        events.push(e);
      }
    }
    return events;
  }
}

/** The records to merge now: the oldest {@link MERGE_AT} of the lowest level that has that many (none if no level does). */
export function mergeGroup(chunks: Chunk[]): Chunk[] {
  const levels = new Map<number, Chunk[]>();
  for (const c of chunks) levels.set(c.level, [...(levels.get(c.level) ?? []), c]);
  const full = [...levels.keys()].filter((l) => levels.get(l)!.length >= MERGE_AT).sort((a, b) => a - b)[0];
  return full === undefined ? [] : levels.get(full)!.slice(0, MERGE_AT);
}
