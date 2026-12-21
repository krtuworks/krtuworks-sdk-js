import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { ErasedOwners } from '../src/erasedOwners.js';
import { ownedByKey, ownedByRecord, ownedInJsonKey, ownerOfKey, ownerOfWrite } from '../src/ownerKeys.js';
import { createParts } from '../src/parts.js';
import { memoryStore, type KrtuStore } from '../src/store.js';
import { FakeServer, options } from './fakeServer.js';

const CLIENT = 'buried.test.web';
const P = `krtu:${CLIENT}:`;
const A = 'pw_guest_aaaaaaaaaaaa';
const B = 'pw_guest_bbbbbbbbbbbb';

/** A store whose writes of `gated` keys wait until `release()`, and which counts the reads of keys under `watched`. */
function watchedStore(gated: (key: string) => boolean, watched: string) {
  const inner = memoryStore();
  let release!: () => void;
  const open = new Promise<void>((r) => (release = r));
  let reach!: () => void;
  const reached = new Promise<void>((r) => (reach = r));
  const reads: string[] = [];
  const store: KrtuStore = {
    ...inner,
    async get<T>(key: string) {
      if (key.startsWith(watched)) reads.push(key);
      return inner.get<T>(key);
    },
    async set(key, value) {
      if (gated(key)) {
        reach();
        await open;
      }
      return inner.set(key, value);
    },
  };
  return { store, inner, release: () => release(), reached, reads };
}

test('a write another client held while the first erased its owner does not survive it (control: another owner survives, and a write that names no owner costs no read of the mark)', async () => {
  const shared = watchedStore((key) => key.includes(':events:'), `${P}erased:`);
  const first = new ErasedOwners(CLIENT);
  const second = new ErasedOwners(CLIENT);
  const learned: string[] = [];
  second.onLearned((owner) => learned.push(owner));
  const firstStore = first.guard(shared.inner);
  const secondStore = second.guard(shared.store);

  const heldA = secondStore.set(`${P}events:${A}`, { events: [1] });
  await shared.reached;
  await first.fence(A);
  shared.release();
  await heldA;
  assert.equal(await shared.inner.get(`${P}events:${A}`), undefined, 'the erased owner\'s held write is gone');
  assert.equal(second.has(A), true, 'and the second client counts the account as deleted from now on');
  assert.deepEqual(learned, [A], 'and is told once');
  await secondStore.set(`${P}events:${A}`, { events: [2] });
  assert.equal(await shared.inner.get(`${P}events:${A}`), undefined, 'a later write for the owner is dropped without landing');

  await secondStore.set(`${P}progress:${B}`, { ops: 1 });
  assert.deepEqual(await shared.inner.get(`${P}progress:${B}`), { ops: 1 }, 'control: another owner\'s write stays');
  const before = shared.reads.length;
  await secondStore.set(`${P}statKinds`, { coins: 'SUM' });
  await secondStore.set(`${P}config:WEB`, { a: 1 });
  assert.equal(shared.reads.length, before, 'a write that names no owner reads no mark');
  await firstStore.set(`${P}progress:${A}`, { ops: 1 });
  assert.equal(await shared.inner.get(`${P}progress:${A}`), undefined, 'the first client drops its own');
});

test('a record that carries its owner (an upload) is held back the same way, and the mark names no id of the account (control: another owner\'s record stays)', async () => {
  const store = memoryStore();
  const first = new ErasedOwners(CLIENT);
  const second = new ErasedOwners(CLIENT);
  first.guard(store);
  const secondStore = second.guard(store);
  await first.fence(A);
  await secondStore.set(`${P}upload:u1`, { owner: A, slot: 's' });
  await secondStore.set(`${P}upload:u2`, { owner: B, slot: 's' });
  assert.equal(await store.get(`${P}upload:u1`), undefined);
  assert.deepEqual(await store.get(`${P}upload:u2`), { owner: B, slot: 's' });
  for (const key of await store.keys('')) assert.equal(key.includes(A), false, `no key of the store names the deleted account: ${key}`);
});

test('a launch deletes what a dead client left for an erased owner, anonymous data and other owners stay', async () => {
  const store = memoryStore();
  const first = new ErasedOwners(CLIENT);
  first.guard(store);
  await first.fence(A);
  await store.set(`${P}events:${A}`, 1);
  await store.set(`${P}events:${A}:chunk`, 1);
  await store.set(`${P}bugs:${A}:r1`, 1);
  await store.set(`${P}upload:u1`, { owner: A });
  await store.set(`${P}events:${B}`, 1);
  await store.set(`${P}upload:u2`, { owner: B });
  await store.set(`${P}events:anon`, 1);
  const later = new ErasedOwners(CLIENT);
  later.guard(store);
  await later.sweep();
  assert.deepEqual((await store.keys(P)).sort(), [`${P}erased:${(await store.keys(`${P}erased:`))[0]!.slice(`${P}erased:`.length)}`, `${P}events:${B}`, `${P}events:anon`, `${P}upload:u2`].sort());
});

/** A store that records what is deleted and scanned (a scan answers with one key whose record names the owner); the parts of an SDK instance are made on it. */
function probeStore(owner: string) {
  const deleted: string[] = [];
  const scanned: string[] = [];
  const store: KrtuStore = {
    get: async (key) => (key.endsWith(':x') ? ({ owner } as never) : undefined),
    set: async () => undefined,
    delete: async (key) => void deleted.push(key),
    keys: async (prefix) => {
      scanned.push(prefix);
      return [`${prefix}x`];
    },
  };
  return { store, deleted, scanned };
}

/** What each of `owners` (by position) deletes and scans when the account of `A` is deleted. */
async function touched(owners: (store: KrtuStore) => ReadonlyArray<{ delete?(owner: string): Promise<unknown> }>): Promise<Array<{ deleted: string[]; scanned: string[] }>> {
  const out: Array<{ deleted: string[]; scanned: string[] }> = [];
  const probe = probeStore(A);
  const list = owners(probe.store);
  for (const entry of list) {
    probe.deleted.length = 0;
    probe.scanned.length = 0;
    await entry.delete?.(A).catch(() => undefined);
    out.push({ deleted: [...probe.deleted], scanned: [...probe.scanned] });
  }
  return out;
}

/** The marks of the uploads carry no owner (the files part takes an erased owner's marks away itself); they are the only keys a deletion reaches that do not name the owner. The save counter of a lane names its player and is a listed family. */
const UNOWNED_MARKS = ['uploadSent:', 'uploadLane:'].map((family) => `${P}${family}`);

/** Every key an owner's deletion reaches names the owner by the key families of `ownerKeys.ts`; a scan reaches only families of that list. */
function ownersThatEscape(seen: Array<{ deleted: string[]; scanned: string[] }>): string[] {
  const escaped: string[] = [];
  const families = [...ownedByKey(CLIENT), ...ownedByRecord(CLIENT), ...ownedInJsonKey(CLIENT)];
  seen.forEach((one, index) => {
    for (const key of one.deleted) if (ownerOfWrite(CLIENT, key, { owner: A }) !== A && !UNOWNED_MARKS.some((m) => key.startsWith(m))) escaped.push(`owner #${index} deletes ${key}`);
    for (const prefix of one.scanned) if (![...families, ...UNOWNED_MARKS].some((f) => prefix.startsWith(f) || f.startsWith(prefix))) escaped.push(`owner #${index} scans ${prefix}`);
  });
  return escaped;
}

test('every owner of a player\'s data names the player in the keys it deletes (the families of ownerKeys.ts), so the fence knows its writes (control: an owner that hides the subject escapes)', async () => {
  const real = await touched((store) => createParts(options(new FakeServer(), { store })).owners);
  assert.ok(real.filter((one) => one.deleted.length + one.scanned.length > 0).length >= 10, 'the probe reached the owners');
  assert.deepEqual(ownersThatEscape(real), []);
  const hidden = await touched((store) => [{ delete: async (_owner: string) => store.delete(`${P}newqueue:00000000`) }]);
  assert.deepEqual(ownersThatEscape(hidden), [`owner #0 deletes ${P}newqueue:00000000`]);
  assert.equal(ownerOfKey(CLIENT, `${P}events:${A}:chunk`), A);
  assert.equal(ownerOfKey(CLIENT, `${P}events:anon`), null, 'the anonymous owner is never erased');
  assert.equal(ownerOfKey(CLIENT, `${P}statKinds`), null);
});

test('the cross-tab lock is made in one place: no other source file reaches the browser locks or keeps a lock queue of its own', () => {
  const root = new URL('../src/', import.meta.url);
  const files: string[] = [];
  const walk = (dir: URL): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(new URL(`${entry.name}/`, dir));
      else if (entry.name.endsWith('.ts')) files.push(new URL(entry.name, dir).pathname);
    }
  };
  walk(root);
  const own = files.filter((f) => /\.locks\b|navigator\??\.locks|LockManager/.test(readFileSync(f, 'utf8')));
  assert.deepEqual(own.map((f) => f.split('/src/')[1]), ['locks.ts']);
});
