import { withLock } from './locks.js';
import type { KrtuStore } from './store.js';

/**
 * The durable note "these owners are to be erased": one list under one key, changed under one lock. The device keeps either this note or the
 * identity of the deleted account until the erasure is done, so a launch that finds either one goes on.
 */
export class ErasureNote {
  constructor(
    private readonly store: KrtuStore,
    clientId: string,
  ) {
    this.key = `krtu:${clientId}:erasing`;
  }

  private readonly key: string;

  /** Every subject the note names; throws when the store cannot be read. */
  async named(): Promise<string[]> {
    const value = await this.store.get<unknown>(this.key);
    return Array.isArray(value) ? value.filter((s): s is string => typeof s === 'string' && s.length > 0) : [];
  }

  /** Puts `subject` on the note (or takes it off): true when the store took the change, false when it refused and the note is as it was. */
  async settle(subject: string, wanted: boolean): Promise<boolean> {
    try {
      await withLock(`${this.key}:lock`, async () => {
        const kept = (await this.named()).filter((s) => s !== subject);
        const next = wanted ? [...kept, subject] : kept;
        if (next.length) await this.store.set(this.key, next);
        else await this.store.delete(this.key);
      });
      return true;
    } catch {
      return false;
    }
  }
}
