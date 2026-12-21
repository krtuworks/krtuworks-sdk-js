import type { IdentityChange } from '../identity.js';
import { withLock } from '../locks.js';

/**
 * What the app is told of who plays, in the order the state changed and never while the identity lock is held. A notice is queued where the state
 * changes (under the lock, so the queue order is the order of the changes); one drainer delivers the queue once no identity section is open, one
 * notice at a time. A listener may call any identity API: what it causes is queued behind the notice it is handling and delivered by the drainer
 * that is already running, so the code that told a change may go on before anyone heard it.
 */
export class IdentityNotices {
  private readonly queue: Array<() => void> = [];
  private readonly changeListeners = new Set<(change: IdentityChange) => void>();
  private readonly deletedListeners = new Set<(subject: string) => void>();
  private readonly waiters: Array<{ target: number; heard: () => void }> = [];
  private sections = 0;
  private draining = false;
  private told = 0;
  private delivered = 0;

  onChange(listener: (change: IdentityChange) => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  onDeleted(listener: (subject: string) => void): () => void {
    this.deletedListeners.add(listener);
    return () => this.deletedListeners.delete(listener);
  }

  tell(change: IdentityChange): void {
    this.post(() => each(this.changeListeners, change));
  }

  tellDeleted(subject: string): void {
    this.post(() => each(this.deletedListeners, subject));
  }

  /** Runs `run` while holding the lock `name`; what was queued meanwhile is delivered after the lock is released. */
  async locked<T>(name: string, run: () => Promise<T>): Promise<T> {
    let opened = false;
    try {
      return await withLock(name, () => {
        opened = true;
        this.sections += 1;
        return run();
      });
    } finally {
      if (opened) this.sections -= 1;
      this.drain();
    }
  }

  /** How many notices were told so far. */
  get toldSoFar(): number {
    return this.told;
  }

  /** Resolves once every notice told before the call was delivered. */
  heard(): Promise<void> {
    if (this.delivered >= this.told) return Promise.resolve();
    const target = this.told;
    return new Promise((heard) => this.waiters.push({ target, heard }));
  }

  private post(deliver: () => void): void {
    this.queue.push(deliver);
    this.told += 1;
    this.drain();
  }

  private drain(): void {
    if (this.sections > 0 || this.draining) return;
    this.draining = true;
    try {
      while (this.sections === 0) {
        const next = this.queue.shift();
        if (!next) break;
        next();
        this.delivered += 1;
        this.release();
      }
    } finally {
      this.draining = false;
    }
  }

  private release(): void {
    for (let i = this.waiters.length - 1; i >= 0; i -= 1) {
      const waiter = this.waiters[i]!;
      if (waiter.target > this.delivered) continue;
      this.waiters.splice(i, 1);
      waiter.heard();
    }
  }
}

function each<T>(listeners: Set<(value: T) => void>, value: T): void {
  for (const listener of [...listeners]) {
    try {
      listener(value);
    } catch {
      // a listener's failure is the app's; the SDK goes on
    }
  }
}
