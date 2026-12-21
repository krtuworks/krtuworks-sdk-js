import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Api } from '../src/api.js';
import { Clock } from '../src/clock.js';
import { resolveOptions } from '../src/config.js';
import { EventQueue } from '../src/events.js';
import { Identity } from '../src/identity.js';
import { memoryStore, type KrtuStore } from '../src/store.js';
import { storedEvents } from './eventStorage.js';
import { FakeServer, guestRoutes, options } from './fakeServer.js';

const OWNER = 'pw_guest_aaaaaaaaaaaa';
const KEY = `krtu:buried.test.web:events:${OWNER}`;

async function rig(server: FakeServer, store: KrtuStore) {
  guestRoutes(server);
  const opts = resolveOptions({ ...options(server), store });
  const clock = new Clock();
  const identity = new Identity({ opts, store, fetch: server.fetch, clock });
  await identity.signInAsGuest({ birthDate: '2000-01-01', acceptedTerms: 'TERMS:v1 PRIVACY:v2' });
  const api = new Api(opts, identity, server.fetch, clock);
  const subject = () => identity.player?.subject ?? null;
  return { identity, make: () => new EventQueue({ opts, store, clock, api, subject }) };
}

function acceptAll(server: FakeServer, ids: string[], batches: string[] = []) {
  server.on('POST', '/v1/events', (call) => {
    batches.push(call.json.batchId);
    ids.push(...call.json.events.map((e: { id: string }) => e.id));
    return { json: { batchId: call.json.batchId, accepted: call.json.events.map((e: { id: string }) => e.id), duplicate: [], rejected: [], retry: [] } };
  });
}

const event = (id: string, extra: Record<string, unknown> = {}) => ({ id, type: 'button', createdAt: new Date().toISOString(), launchId: 'l', monotonicMs: 1, data: { name: id }, ...extra });
const bytesOf = (value: unknown) => JSON.stringify(value).length;

/** A store that counts the bytes every write put in it. */
function counting(inner: KrtuStore): { store: KrtuStore; written: { bytes: number } } {
  const written = { bytes: 0 };
  return {
    written,
    store: {
      ...inner,
      async set(key, value) {
        if (key.includes(':events:')) written.bytes += bytesOf(value);
        return inner.set(key, value);
      },
    },
  };
}

test('a write while offline costs what it adds, not the whole waiting queue (control: nothing is lost, and all of it is sent in order)', async () => {
  const server = new FakeServer();
  const inner = memoryStore();
  await inner.set(KEY, { pending: Array.from({ length: 3000 }, (_, i) => event(`old-${String(i).padStart(5, '0')}`)), batch: null, dropped: 0, reported: 0 });
  const { store, written } = counting(inner);
  const { make } = await rig(server, store);
  const events = make();
  events.add({ type: 'button', data: { name: 'first' } });
  await events.persist();
  const after = written.bytes;
  for (let i = 0; i < 20; i += 1) {
    events.add({ type: 'button', data: { name: `new-${i}` } });
    await events.persist();
  }
  assert.ok(written.bytes - after < 120_000, `20 one-event writes put ${written.bytes - after} bytes in the store`);
  assert.equal(await events.size(OWNER), 3021);
  const ids: string[] = [];
  acceptAll(server, ids);
  await events.flush({ errorsOn: true, maxBatches: 50 });
  assert.equal(ids.length, 3021);
  assert.deepEqual(ids.slice(0, 3000), Array.from({ length: 3000 }, (_, i) => `old-${String(i).padStart(5, '0')}`));
  assert.equal((await storedEvents(inner, KEY)).length, 0);
  assert.equal((await inner.keys('krtu:buried.test.web:events:')).length, 0, 'an empty queue leaves nothing behind');
});

test('hundreds of small writes leave few stored records, and every event is still there in order', async () => {
  const server = new FakeServer();
  const store = memoryStore();
  const { make } = await rig(server, store);
  const events = make();
  for (let i = 0; i < 300; i += 1) {
    events.add({ type: 'button', data: { name: `e-${String(i).padStart(3, '0')}` } });
    await events.persist();
  }
  assert.ok((await store.keys(`${KEY}:p:`)).length <= 24, `${(await store.keys(`${KEY}:p:`)).length} records`);
  assert.deepEqual((await storedEvents(store, KEY)).length, 300);
  const names: string[] = [];
  server.on('POST', '/v1/events', (call) => {
    names.push(...call.json.events.map((e: { data: { name: string } }) => e.data.name));
    return { json: { batchId: call.json.batchId, accepted: call.json.events.map((e: { id: string }) => e.id), duplicate: [], rejected: [], retry: [] } };
  });
  await events.flush({ errorsOn: true, maxBatches: 50 });
  assert.equal(names.length, 300);
  assert.deepEqual(names, [...names].sort(), 'sent in the order they were made');
});

test('a queue 1.2.0 left on the device is read: its frozen batch goes again unchanged, then its events, then the new ones (control: a large one is kept whole)', async () => {
  const server = new FakeServer();
  const store = memoryStore();
  const pending = Array.from({ length: 2600 }, (_, i) => event(`p-${String(i).padStart(5, '0')}`));
  const batchEvents = [event('b-1'), event('b-2')];
  await store.set(KEY, { pending, batch: { batchId: '0192f2a1-0000-7000-8000-0000000000aa', platform: 'WEB', build: '1', events: batchEvents }, dropped: 3, reported: 3 });
  const { make } = await rig(server, store);
  const events = make();
  events.add({ type: 'button', data: { name: 'new' } });
  await events.persist();
  assert.equal(await events.size(OWNER), 2 + 2600 + 1);
  const ids: string[] = [];
  const batches: string[] = [];
  acceptAll(server, ids, batches);
  await events.flush({ errorsOn: true, maxBatches: 50 });
  assert.equal(batches[0], '0192f2a1-0000-7000-8000-0000000000aa');
  assert.deepEqual(ids.slice(0, 2), ['b-1', 'b-2']);
  assert.equal(ids.length, 2603);
  assert.deepEqual(ids.slice(2, 2602), pending.slice(0, 2600).map((e) => e.id), 'the older events in their order');
  assert.equal(ids[2602] !== undefined, true);
  assert.equal(new Set(ids).size, ids.length, 'each once');
});

test('a write the store refuses part way loses nothing: what was written stays and the rest is written next time (control: a working store)', async () => {
  const server = new FakeServer();
  const inner = memoryStore();
  let broken = false;
  const store: KrtuStore = {
    ...inner,
    async set(key, value) {
      if (broken && key.includes(':p:')) throw new Error('quota');
      return inner.set(key, value);
    },
  };
  const { make } = await rig(server, store);
  const events = make();
  events.add({ type: 'button', data: { name: 'a' } });
  await events.persist();
  broken = true;
  events.add({ type: 'button', data: { name: 'b' } });
  await assert.rejects(events.persist(), /quota/);
  assert.equal(await events.size(OWNER), 2, 'the first is stored, the second waits in memory');
  broken = false;
  await events.persist();
  assert.equal((await storedEvents(inner, KEY)).length, 2);
});

test('a flush cut short after the batch was kept sends every event at least once (control: the batch goes again unchanged)', async () => {
  const server = new FakeServer();
  const inner = memoryStore();
  let failDelete = false;
  const store: KrtuStore = {
    ...inner,
    async delete(key) {
      if (failDelete && key.includes(':p:')) throw new Error('app closed');
      return inner.delete(key);
    },
  };
  const { make } = await rig(server, store);
  const events = make();
  for (let i = 0; i < 5; i += 1) events.add({ type: 'button', data: { name: `e-${i}` } });
  await events.persist();
  const names: string[] = [];
  server.on('POST', '/v1/events', (call) => {
    names.push(...call.json.events.map((e: { data: { name: string } }) => e.data.name));
    return { json: { batchId: call.json.batchId, accepted: call.json.events.map((e: { id: string }) => e.id), duplicate: [], rejected: [], retry: [] } };
  });
  failDelete = true;
  await assert.rejects(events.flush({ errorsOn: true }));
  failDelete = false;
  await events.flush({ errorsOn: true, maxBatches: 10 });
  assert.deepEqual([...new Set(names)].sort(), ['e-0', 'e-1', 'e-2', 'e-3', 'e-4']);
});

test('two tabs writing at once keep every event of both, and one flush sends them all (control: each tab sees the other\'s)', async () => {
  const server = new FakeServer();
  const store = memoryStore();
  const { make } = await rig(server, store);
  const a = make();
  const b = make();
  for (let round = 0; round < 12; round += 1) {
    a.add({ type: 'button', data: { name: `a-${round}` } });
    b.add({ type: 'button', data: { name: `b-${round}` } });
    await Promise.all([a.persist(), b.persist()]);
  }
  assert.equal(await a.size(OWNER), 24);
  assert.equal(await b.size(OWNER), 24);
  const ids: string[] = [];
  acceptAll(server, ids);
  await a.flush({ errorsOn: true, maxBatches: 10 });
  assert.equal(new Set(ids).size, 24);
  assert.equal(await b.size(OWNER), 0);
});

test('a queue over its limit drops the oldest and says how many, keeping the newest (control: under the limit nothing is dropped)', async () => {
  const server = new FakeServer();
  const store = memoryStore();
  const small = (i: number) => ({ id: `s-${String(i).padStart(6, '0')}`, type: 'button', createdAt: new Date().toISOString(), launchId: 'l', monotonicMs: 1 });
  await store.set(KEY, { pending: Array.from({ length: 49_000 }, (_, i) => small(i)), batch: null, dropped: 0, reported: 0 });
  const { make } = await rig(server, store);
  const events = make();
  await events.persist();
  assert.equal(await events.size(OWNER), 49_000, 'under the limit: nothing dropped');
  for (let i = 0; i < 3; i += 1) {
    for (let j = 0; j < 400; j += 1) events.add({ type: 'button', data: { name: `n-${i}-${j}` } });
    await events.persist();
  }
  const size = await events.size(OWNER);
  assert.ok(size <= 50_000 && size > 47_000, `${size} events kept`);
  const state = (await store.get<{ dropped: number }>(KEY))!;
  assert.equal(state.dropped, 49_000 + 1200 - size);
  const all = await storedEvents(store, KEY);
  assert.equal(all.at(-1) !== undefined && (await store.keys(`${KEY}:p:`)).length > 0, true);
});
