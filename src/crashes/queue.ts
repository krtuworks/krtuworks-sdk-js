import type { KrtuStore } from '../store.js';
import type { Waiting } from './model.js';
import { eachOf } from '../playerData.js';

/** The reports waiting on this device, kept per player until the server has them. */
export class CrashQueue {
  constructor(private readonly d: { clientId: string; store: KrtuStore }) {}

  private prefix(owner: string): string {
    return `krtu:${this.d.clientId}:crashes:${owner}:`;
  }

  /** How many reports wait for `owner`. */
  async count(owner: string): Promise<number> {
    return (await this.d.store.keys(this.prefix(owner))).length;
  }

  async add(owner: string, waiting: Waiting): Promise<void> {
    await this.d.store.set(`${this.prefix(owner)}${waiting.reportId}`, waiting);
  }

  /** The reports of `owner`, oldest first, with the key each is kept under. */
  async list(owner: string): Promise<Array<{ key: string; w: Waiting }>> {
    const keys = await this.d.store.keys(this.prefix(owner));
    return (await Promise.all(keys.map(async (k) => ({ key: k, w: await this.d.store.get<Waiting>(k) }))))
      .filter((e): e is { key: string; w: Waiting } => !!e.w)
      .sort((a, b) => a.w.madeAt - b.w.madeAt);
  }

  async update(key: string, waiting: Waiting): Promise<void> {
    await this.d.store.set(key, waiting);
  }

  async remove(key: string): Promise<void> {
    await this.d.store.delete(key);
  }

  /** Hands one owner's waiting reports to another (the anonymous queue to the first player, a confirmed merge). */
  async move(from: string, to: string): Promise<void> {
    for (const key of await this.d.store.keys(this.prefix(from))) {
      const w = await this.d.store.get<Waiting>(key);
      if (w) await this.d.store.set(`${this.prefix(to)}${w.reportId}`, w);
      await this.d.store.delete(key);
    }
  }

  async drop(owner: string): Promise<void> {
    await eachOf(await this.d.store.keys(this.prefix(owner)), (key) => this.d.store.delete(key));
  }
}
