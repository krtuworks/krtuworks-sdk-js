import { KrtuworksError } from './errors.js';

/**
 * Where the SDK keeps what must outlive the page: tokens, the device key, queued events, progress and
 * uploads. Values are structured-cloneable (plain objects, Uint8Array, CryptoKey): the device's private
 * key is a non-extractable CryptoKey and is only ever stored as one, never as bytes. The SDK serializes its read-then-write
 * sections across the tabs of one origin (Web Locks); a store that two processes share (a custom one) is not covered by that.
 */
export interface KrtuStore {
  get<T = unknown>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  /** Every key that starts with `prefix`. */
  keys(prefix: string): Promise<string[]>;
}

/** Kept in this process only (tests, servers, a page that must remember nothing). */
export function memoryStore(): KrtuStore {
  const data = new Map<string, unknown>();
  return {
    async get<T>(key: string) {
      return data.has(key) ? (structuredClone(data.get(key)) as T) : undefined;
    },
    async set(key, value) {
      data.set(key, structuredClone(value));
    },
    async delete(key) {
      data.delete(key);
    },
    async keys(prefix) {
      return [...data.keys()].filter((k) => k.startsWith(prefix));
    },
  };
}

/** A failed use of a connection the browser closed (storage cleared, the origin's data evicted): worth one new connection. */
function connectionLost(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { name?: string }).name === 'InvalidStateError';
}

/** The browser's IndexedDB: one object store, survives reloads, shared by the origin's tabs. */
export function indexedDbStore(name = 'krtuworks-sdk'): KrtuStore {
  let db: Promise<IDBDatabase> | null = null;
  const forget = (): void => {
    db = null;
  };
  const open = (): Promise<IDBDatabase> => {
    db ??= new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(name, 1);
      req.onupgradeneeded = () => req.result.createObjectStore('kv');
      req.onsuccess = () => {
        const opened = req.result;
        // A closed connection is never used again; the next call opens a new one.
        opened.onclose = forget;
        opened.onversionchange = () => {
          opened.close();
          forget();
        };
        resolve(opened);
      };
      req.onerror = () => reject(req.error);
    }).catch((err) => {
      // A failed open is not kept for ever: the next call tries again.
      forget();
      throw err;
    });
    return db;
  };
  /** Runs one request in its own transaction; a write resolves only when the transaction is complete (an abort, such as a full disk, rejects). */
  const once = async <T>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
    const transaction = (await open()).transaction('kv', mode);
    return new Promise<T>((resolve, reject) => {
      const req = work(transaction.objectStore('kv'));
      transaction.oncomplete = () => resolve(req.result);
      transaction.onabort = () => reject(transaction.error ?? req.error);
      transaction.onerror = () => reject(transaction.error ?? req.error);
    });
  };
  const run = async <T>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
    try {
      return await once(mode, work);
    } catch (err) {
      if (!connectionLost(err)) throw err;
      forget();
      return once(mode, work);
    }
  };
  return {
    async get<T>(key: string) {
      return (await run('readonly', (store) => store.get(key))) as T | undefined;
    },
    async set(key, value) {
      await run('readwrite', (store) => store.put(value, key));
    },
    async delete(key) {
      await run('readwrite', (store) => store.delete(key));
    },
    async keys(prefix) {
      const range = IDBKeyRange.bound(prefix, `${prefix}\uffff`);
      return ((await run('readonly', (store) => store.getAllKeys(range))) as IDBValidKey[]).map(String);
    },
  };
}

/**
 * IndexedDB where there is one. Anywhere else (Node, React Native …) there is no default: the guest's
 * device key, tokens and queued data must outlive the process, so the app passes its own `store`.
 */
export function defaultStore(): KrtuStore {
  if (typeof indexedDB === 'undefined') {
    throw new KrtuworksError('store_required', 'There is no IndexedDB here: pass a persistent `store` to initialize (memoryStore() keeps nothing after the process ends).');
  }
  return indexedDbStore();
}
