import type { KrtuStore } from '../src/store.js';

/** A store that can be told to refuse: once for one matching call, or for every call (the app was closed in the middle of a step). */
export interface FaultyStore extends KrtuStore {
  /** The next call that matches fails once; the ones after it work. */
  failOnce(match: (op: 'get' | 'set' | 'delete' | 'keys', key: string) => boolean): void;
  /** Every call fails from now on, until `revive`. */
  die(): void;
  /** Every call fails after `calls` more calls that work. */
  dieAfter(calls: number): void;
  revive(): void;
  readonly failures: string[];
}

export function faultyStore(base: KrtuStore): FaultyStore {
  let once: ((op: 'get' | 'set' | 'delete' | 'keys', key: string) => boolean) | null = null;
  let dead = false;
  let budget: number | null = null;
  const failures: string[] = [];
  const check = (op: 'get' | 'set' | 'delete' | 'keys', key: string): void => {
    if (budget !== null) {
      if (budget <= 0) dead = true;
      else budget -= 1;
    }
    if (dead) {
      failures.push(`${op} ${key}`);
      throw new Error('the store is gone');
    }
    if (once?.(op, key)) {
      once = null;
      failures.push(`${op} ${key}`);
      throw new Error('the store refused once');
    }
  };
  return {
    async get<T>(key: string) {
      check('get', key);
      return base.get<T>(key);
    },
    async set(key, value) {
      check('set', key);
      await base.set(key, value);
    },
    async delete(key) {
      check('delete', key);
      await base.delete(key);
    },
    async keys(prefix) {
      check('keys', prefix);
      return base.keys(prefix);
    },
    failOnce(match) {
      once = match;
    },
    die() {
      dead = true;
    },
    dieAfter(calls) {
      budget = calls;
    },
    revive() {
      dead = false;
      budget = null;
      once = null;
    },
    failures,
  };
}
