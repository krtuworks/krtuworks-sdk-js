import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ErasureNote } from '../src/erasureNote.js';
import { memoryStore, type KrtuStore } from '../src/store.js';

const NOTE = 'krtu:c:erasing';

/** A store whose reads of the note pause until `release`, so two writers can be made to overlap. */
function slowReads(base: KrtuStore) {
  const waiters: Array<() => void> = [];
  let slow = false;
  return {
    store: {
      get: async <T>(key: string) => {
        const value = await base.get<T>(key);
        if (slow && key === NOTE) await new Promise<void>((resolve) => waiters.push(resolve));
        return value;
      },
      set: (key: string, value: unknown) => base.set(key, value),
      delete: (key: string) => base.delete(key),
      keys: (prefix: string) => base.keys(prefix),
    } as KrtuStore,
    slowDown: () => (slow = true),
    release: () => {
      slow = false;
      for (const w of waiters.splice(0)) w();
    },
    waiting: () => waiters.length,
  };
}

test('two notes over one store that change the list at the same time lose no entry and bring none back (control: one at a time)', async () => {
  for (const overlap of [true, false]) {
    const base = memoryStore();
    const slow = slowReads(base);
    await base.set(NOTE, ['finished']);
    const one = new ErasureNote(slow.store, 'c');
    const two = new ErasureNote(slow.store, 'c');
    if (overlap) slow.slowDown();
    const x = one.settle('x', true);
    const finishing = two.settle('finished', false);
    const y = two.settle('y', true);
    if (overlap) {
      await new Promise((r) => setTimeout(r, 30));
      slow.release();
      // The first reader has the lock: the others queue behind it, so one release lets them read in turn.
      for (let i = 0; i < 6; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
        slow.release();
      }
    }
    await Promise.all([x, finishing, y]);
    assert.deepEqual(((await base.get<string[]>(NOTE)) ?? []).sort(), ['x', 'y'], `overlap ${overlap}: both new entries are kept, the finished one is gone`);
  }
});
