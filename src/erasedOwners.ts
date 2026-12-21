import { sha256Hex } from './ids.js';
import { clientPrefix, erasedPrefix, ownedByRecordKey, ownerOfKey, ownerOfWrite } from './ownerKeys.js';
import type { KrtuStore } from './store.js';

/** A write that has started and not ended: what it writes decides whose it is. */
interface Writing {
  key: string;
  value: unknown;
  done: Promise<unknown>;
}

/** Whether a write of `value` under `key` belongs to `owner`: the key names the owner, or the record does. */
function belongsTo(owner: string, key: string, value: unknown): boolean {
  if (key.includes(owner)) return true;
  return typeof value === 'object' && value !== null && (value as { owner?: unknown }).owner === owner;
}

/**
 * The fence of an erasure. A save, a queued event or a report is made for its owner some time before it reaches the store (hashing,
 * numbering, a timer); when the owner's account is erased in between, the write would land after the erasure said it was done. The store
 * the SDK works on is wrapped here: `fence(owner)` waits for the writes of that owner already under way and from then on every write that
 * belongs to the owner is dropped, so what the erasure deletes is all there will ever be. An owner is erased for good (a deleted account
 * never plays again), so the fence is kept as long as the process runs.
 *
 * Another client on the same store (another tab) is told by a permanent mark in the store, written before the erasure deletes anything: a write
 * for an owner (see `ownerKeys.ts`) looks for the mark once it has landed and takes itself away when it finds it (and the account counts as deleted for
 * this client too), so a write that was held while the other client erased lands for nothing. A write that names no owner costs no read. `sweep` finishes what a client that died left.
 */
export class ErasedOwners {
  private readonly erased = new Set<string>();
  private readonly writing = new Set<Writing>();
  private readonly hashes = new Map<string, string>();
  private inner: KrtuStore | null = null;
  private learned: (owner: string) => void = () => undefined;

  constructor(private readonly clientId: string) {}

  /** `told` is called once for an owner this client learns of from another client's mark: the account is deleted, the same as if the server had said so. */
  onLearned(told: (owner: string) => void): void {
    this.learned = told;
  }

  /** Whether the account of `owner` is erased on this device. */
  has(owner: string): boolean {
    return this.erased.has(owner);
  }

  private async markOf(owner: string): Promise<string> {
    let hash = this.hashes.get(owner);
    if (hash === undefined) {
      hash = await sha256Hex(owner);
      this.hashes.set(owner, hash);
    }
    return erasedPrefix(this.clientId) + hash;
  }

  /**
   * From now on nothing is written for `owner`; resolves once what was being written has ended. The mark for the other clients is written first;
   * the answer is whether the mark is in the store (written and read back): without it another client's late write is not recognised, so the
   * erasure is not finished and is asked again. This client's own fence holds either way.
   */
  async fence(owner: string): Promise<boolean> {
    let marked = false;
    if (this.inner) {
      try {
        const mark = await this.markOf(owner);
        await this.inner.set(mark, 1);
        marked = (await this.inner.get(mark)) !== undefined;
      } catch {
        // The store refused: the answer stays false.
      }
    }
    this.erased.add(owner);
    const pending = [...this.writing].filter((w) => belongsTo(owner, w.key, w.value)).map((w) => w.done);
    await Promise.allSettled(pending);
    return marked;
  }

  /** Deletes what a client left for an owner that another one erased (and that this one has not heard of): run at the start. */
  async sweep(): Promise<void> {
    const store = this.inner;
    if (!store) return;
    const marks = new Set((await store.keys(erasedPrefix(this.clientId))).map((key) => key.slice(erasedPrefix(this.clientId).length)));
    if (marks.size === 0) return;
    for (const key of await store.keys(clientPrefix(this.clientId))) {
      const owner = ownerOfKey(this.clientId, key) ?? (ownedByRecordKey(this.clientId, key) ? ownerOfWrite(this.clientId, key, await store.get(key)) : null);
      if (owner !== null && marks.has(await sha256Hex(owner))) await store.delete(key);
    }
  }

  /** Whether another client's mark of `owner` is in the store; a positive answer is kept (an owner is erased for good). */
  private async marked(owner: string): Promise<boolean> {
    try {
      if ((await this.inner!.get(await this.markOf(owner))) === undefined) return false;
    } catch {
      return false;
    }
    if (!this.erased.has(owner)) {
      this.erased.add(owner);
      this.learned(owner);
    }
    return true;
  }

  /** `store` with the fence in front of its writes. */
  guard(store: KrtuStore): KrtuStore {
    this.inner = store;
    return {
      get: (key) => store.get(key),
      delete: (key) => store.delete(key),
      keys: (prefix) => store.keys(prefix),
      set: async (key, value) => {
        for (const owner of this.erased) if (belongsTo(owner, key, value)) return;
        const write: Writing = { key, value, done: Promise.resolve() };
        write.done = store.set(key, value);
        this.writing.add(write);
        try {
          await write.done;
        } finally {
          this.writing.delete(write);
        }
        const owner = ownerOfWrite(this.clientId, key, value);
        if (owner !== null && (await this.marked(owner))) await store.delete(key);
      },
    };
  }
}
