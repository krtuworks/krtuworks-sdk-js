import type { KrtuStore } from '../src/store.js';

/** Every event waiting under a queue key, in order: the events kept in the queue's own record, then the stored records. */
export async function storedEvents(store: KrtuStore, key: string): Promise<Array<{ id: string }>> {
  const head = (await store.get<{ pending: Array<{ id: string }> }>(key))?.pending ?? [];
  const logged: Array<{ id: string }> = [];
  for (const k of (await store.keys(`${key}:p:`)).sort()) logged.push(...((await store.get<Array<{ id: string }>>(k)) ?? []));
  return [...head, ...logged];
}
