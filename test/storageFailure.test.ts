import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Clock } from '../src/clock.js';
import { resolveOptions } from '../src/config.js';
import { Identity } from '../src/identity.js';
import { indexedDbStore, memoryStore, type KrtuStore } from '../src/store.js';
import { FakeServer, guestRoutes, options } from './fakeServer.js';

/** A store whose writes can be made to fail, as a full disk or a revoked storage permission does. */
function flaky(): { store: KrtuStore; failWrites: { on: boolean } } {
  const inner = memoryStore();
  const failWrites = { on: false };
  const store: KrtuStore = {
    get: (k) => inner.get(k),
    keys: (p) => inner.keys(p),
    delete: async (k) => {
      if (failWrites.on) throw new Error('QuotaExceededError');
      return inner.delete(k);
    },
    set: async (k, v) => {
      if (failWrites.on) throw new Error('QuotaExceededError');
      return inner.set(k, v);
    },
  };
  return { store, failWrites };
}

test('tokens the store refused to take are still the ones used (a refresh token is single use); control: with a working store they are stored', async () => {
  const server = new FakeServer();
  guestRoutes(server);
  const spent = new Set<string>();
  const inner = server.on.bind(server);
  // The refresh grant spends its token: a second use is refused as the real server does.
  const original = (server as unknown as { routes: Map<string, (c: any) => any> }).routes.get('POST /oidc/token')!;
  inner('POST', '/oidc/token', (call: any) => {
    if (call.form.get('grant_type') === 'refresh_token') {
      const used = call.form.get('refresh_token');
      if (spent.has(used)) return { status: 400, json: { error: 'invalid_grant', error_description: 'refresh token already used' } };
      spent.add(used);
    }
    return original(call);
  });
  const { store, failWrites } = flaky();
  const opts = resolveOptions({ ...options(server), store });
  const identity = new Identity({ opts, store, fetch: server.fetch, clock: new Clock() });
  await identity.signInAsGuest({ birthDate: '2000-01-01', acceptedTerms: 'TERMS:v1 PRIVACY:v2' });
  const first = await identity.accessToken(true);
  failWrites.on = true;
  const second = await identity.accessToken(true);
  assert.notEqual(second, first, 'the refresh went through although the store refused the new tokens');
  const third = await identity.accessToken(true);
  assert.notEqual(third, second, 'the next refresh uses the new refresh token, not the spent one');
  assert.equal(identity.player?.kind, 'guest', 'the player stays signed in');
  failWrites.on = false;
  const fourth = await identity.accessToken(true);
  assert.notEqual(fourth, third);
  const another = new Identity({ opts, store, fetch: server.fetch, clock: new Clock() });
  await another.load();
  assert.equal(another.player?.subject, identity.player?.subject, 'once the store works again the latest tokens are in it');
  assert.equal(await another.accessToken(), fourth);
});

/** A minimal IndexedDB: enough to see how the store treats a closed connection and a transaction that aborts. */
function fakeIndexedDb(): { install: () => () => void; closeAll: () => void; abortNextWrite: { on: boolean }; opens: () => number } {
  const data = new Map<string, unknown>();
  const connections: Array<{ closed: boolean; onclose: (() => void) | null }> = [];
  const abortNextWrite = { on: false };
  let opens = 0;
  const factory = {
    open() {
      opens += 1;
      const req: any = { onsuccess: null, onerror: null, onupgradeneeded: null };
      queueMicrotask(() => {
        const conn: any = {
          closed: false,
          onclose: null,
          onversionchange: null,
          close() {
            this.closed = true;
          },
          transaction(_name: string, mode: string) {
            if (conn.closed) throw Object.assign(new Error('The database connection is closing.'), { name: 'InvalidStateError' });
            const tx: any = { oncomplete: null, onabort: null, onerror: null, error: null };
            // As a browser does: the request succeeds first, the transaction completes (or aborts) after it.
            const settle = (r: any, apply: () => void): any => {
              setTimeout(() => {
                apply();
                r.onsuccess?.();
                setTimeout(() => {
                  if (mode === 'readwrite' && abortNextWrite.on) {
                    abortNextWrite.on = false;
                    data.clear();
                    tx.error = Object.assign(new Error('quota'), { name: 'QuotaExceededError' });
                    tx.onabort?.();
                  } else tx.oncomplete?.();
                }, 0);
              }, 0);
              return r;
            };
            tx.objectStore = () => ({
              put: (value: unknown, key: string) => settle({ result: undefined }, () => data.set(key, value)),
              get: (key: string) => settle({ result: data.get(key) }, () => undefined),
              delete: (key: string) => settle({ result: undefined }, () => data.delete(key)),
              getAllKeys: () => settle({ result: [...data.keys()] }, () => undefined),
            });
            void mode;
            return tx;
          },
        };
        connections.push(conn);
        req.result = conn;
        req.onsuccess?.();
      });
      return req;
    },
  };
  return {
    install() {
      const g = globalThis as any;
      const before = { indexedDB: g.indexedDB, range: g.IDBKeyRange };
      g.indexedDB = factory;
      g.IDBKeyRange = { bound: () => null };
      return () => {
        g.indexedDB = before.indexedDB;
        g.IDBKeyRange = before.range;
      };
    },
    closeAll() {
      for (const c of connections) {
        c.closed = true;
        c.onclose?.();
      }
    },
    abortNextWrite,
    opens: () => opens,
  };
}

test('a connection the browser closed is opened again (control: a working connection is reused)', async () => {
  const fake = fakeIndexedDb();
  const restore = fake.install();
  try {
    const store = indexedDbStore('t');
    await store.set('a', 1);
    await store.get('a');
    assert.equal(fake.opens(), 1, 'one connection serves the calls');
    fake.closeAll();
    await store.set('b', 2);
    assert.equal(await store.get('b'), 2);
    assert.equal(fake.opens(), 2);
  } finally {
    restore();
  }
});

test('a write resolves only when its transaction completed: an abort rejects it (control: the next write succeeds)', async () => {
  const fake = fakeIndexedDb();
  const restore = fake.install();
  try {
    const store = indexedDbStore('t');
    fake.abortNextWrite.on = true;
    await assert.rejects(store.set('a', 1), (e: any) => e.name === 'QuotaExceededError');
    await store.set('a', 2);
    assert.equal(await store.get('a'), 2);
  } finally {
    restore();
  }
});
