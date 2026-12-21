import { SPLIT_AFTER, SUSPECT_AFTER } from './events/isolation.js';

/** What to do after a request was refused with an error of the server's own (a 500): wait and send the same again, send fewer at once, or leave the item for last. */
export type Refusal = 'retry' | 'split' | 'park' | 'give_up';

/**
 * Keeps one item the server refuses for ever from blocking the others of a queue, without ever dropping an item because the
 * server was down. Repeated refusals of a request of several items cut how many go in one request (and answers bring it back);
 * one item refused alone is sent after the others; it is given up only when the server took another item of the queue after
 * its last refusal and refuses it again, so a server that is simply down never costs an item. A queue that must never lose
 * an item (`keeps`) never gives one up: a refused item waits behind the others, held for a growing pause (up to an hour).
 */
export class Refusals {
  private okAt = 0;
  /** Counts what happened in order, so that "after" never depends on a clock's resolution. */
  private step = 0;
  private streak = 0;
  private cap: number;
  private readonly suspects = new Map<string, { fails: number; at: number }>();

  private readonly holds = new Map<string, number>();

  constructor(
    private readonly most: number,
    private readonly keeps = false,
  ) {
    this.cap = most;
  }

  /** Whether `id` is held back for a pause after being refused alone (only in a queue that keeps its items). */
  held(id: string, now = Date.now()): boolean {
    return (this.holds.get(id) ?? 0) > now;
  }

  /** How many items one request may carry now. */
  get limit(): number {
    return this.cap;
  }

  /** Whether `id` was refused alone before: it goes after the items that were not. */
  suspected(id: string): boolean {
    return this.suspects.has(id);
  }

  /** The server took `ids` (any answer that settles them): it is up, and they are not suspected. */
  served(ids: readonly string[]): void {
    this.okAt = ++this.step;
    this.streak = 0;
    this.cap = Math.min(this.most, this.cap * 2);
    for (const id of ids) {
      this.suspects.delete(id);
      this.holds.delete(id);
    }
  }

  /** The network is back or the player changed: nothing is held for its pause any more. */
  release(): void {
    this.holds.clear();
  }

  /** Items that left the queue some other way. */
  forget(ids: readonly string[]): void {
    for (const id of ids) {
      this.suspects.delete(id);
      this.holds.delete(id);
    }
  }

  /** `ids` were sent in one request and the server refused it with an error of its own. */
  refused(ids: readonly string[]): Refusal {
    if (ids.length > 1) {
      this.streak += 1;
      if (this.streak < SPLIT_AFTER) return 'retry';
      this.streak = 0;
      this.cap = Math.max(1, Math.ceil(ids.length / 2));
      return 'split';
    }
    const id = ids[0]!;
    const seen = this.suspects.get(id) ?? { fails: 0, at: 0 };
    if (!this.keeps && seen.fails >= SUSPECT_AFTER && this.okAt > seen.at) {
      this.suspects.delete(id);
      return 'give_up';
    }
    this.suspects.set(id, { fails: seen.fails + 1, at: ++this.step });
    if (this.keeps) this.holds.set(id, Date.now() + Math.min(3_600_000, 5_000 * 2 ** Math.min(seen.fails, 10)));
    return 'park';
  }
}
