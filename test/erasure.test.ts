import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Erasure } from '../src/erasure.js';
import { Krtuworks } from '../src/client.js';
import { memoryStore, type KrtuStore } from '../src/store.js';
import type { IdentityChange } from '../src/identity.js';
import type { PlayerData } from '../src/playerData.js';
import { FakeServer, guestRoutes, options, tokenAnswer, type Reply } from './fakeServer.js';
import { faultyStore } from './storeFaults.js';

const A = 'pw_guest_aaaaaaaaaaaa';
const B = 'pw_guest_bbbbbbbbbbbb';
const CLIENT = 'krtu:buried.test.web';
const TERMS = { birthDate: '2000-01-01', acceptedTerms: 'TERMS:v1 PRIVACY:v2' };
const refusal = (status: number, code: string): Reply => ({ status, json: { error: { code, message: code } } });

/** A part that keeps `count` keys per owner and deletes them one by one, like a part with a prefix to clear. */
function part(store: ReturnType<typeof faultyStore>, name: string, count: number): PlayerData {
  return {
    delete: async (owner) => {
      let first: unknown;
      let failed = false;
      for (let i = 0; i < count; i += 1) {
        try {
          await store.delete(`${name}:${owner}:${i}`);
        } catch (error) {
          if (!failed) first = error;
          failed = true;
        }
      }
      if (failed) throw first;
    },
  };
}

async function seed(store: ReturnType<typeof faultyStore>, names: string[], owner: string, count: number): Promise<void> {
  for (const name of names) for (let i = 0; i < count; i += 1) await store.set(`${name}:${owner}:${i}`, { owner });
}

async function left(store: ReturnType<typeof faultyStore>, owner: string): Promise<string[]> {
  return (await store.keys('')).filter((k) => k.includes(`:${owner}:`)).sort();
}

const NOTE = `${CLIENT}:erasing`;
/** An erasure whose device holds no identity of the account. */
const noIdentity = { release: async () => true };

test('a store that refuses one key once does not stop the other parts or the other keys of the part, and the next launch finishes the rest', async () => {
  const store = faultyStore(memoryStore());
  const parts = ['events', 'economy', 'files'];
  await seed(store, parts, 'owner1', 3);
  await seed(store, parts, 'owner2', 3);
  store.failOnce((op, key) => op === 'delete' && key === 'economy:owner1:1');
  const erasure = new Erasure({ clientId: 'buried.test.web', store, fence: async () => true, owners: parts.map((name) => part(store, name, 3)), playing: () => null, identity: noIdentity });
  await erasure.erase('owner1');
  assert.deepEqual(await left(store, 'owner1'), ['economy:owner1:1'], 'only the key the store refused is left: every other key of every part is gone');
  assert.deepEqual(await store.get(NOTE), ['owner1'], 'the note stays while a key is left');
  assert.equal((await left(store, 'owner2')).length, 9, "control: another player's data is all there");

  // The next launch: a new erasure on the same store finishes what the note names.
  const next = new Erasure({ clientId: 'buried.test.web', store, fence: async () => true, owners: parts.map((name) => part(store, name, 3)), playing: () => null, identity: noIdentity });
  await next.finishLeft();
  assert.deepEqual(await left(store, 'owner1'), []);
  assert.equal(await store.get(NOTE), undefined, 'the note goes when every part is done');
  assert.equal((await left(store, 'owner2')).length, 9, "another player's data is still all there");
});

test('the app closed between two parts: the note was written first, the rest is erased on the next launch', async () => {
  const store = faultyStore(memoryStore());
  const parts = ['events', 'economy', 'files'];
  await seed(store, parts, 'owner1', 2);
  await seed(store, parts, 'owner2', 2);
  // The note (a read and a write) and the first part (two deletes) work, then the process is gone.
  store.dieAfter(4);
  const erasure = new Erasure({ clientId: 'buried.test.web', store, fence: async () => true, owners: parts.map((name) => part(store, name, 2)), playing: () => null, identity: noIdentity });
  await erasure.erase('owner1');
  store.revive();
  assert.deepEqual(await store.get(NOTE), ['owner1'], 'the note survived the stop');
  const remaining = await left(store, 'owner1');
  assert.ok(remaining.length > 0 && remaining.length < 6, `part of the data is gone, part is not: ${remaining.join(', ')}`);
  const next = new Erasure({ clientId: 'buried.test.web', store, fence: async () => true, owners: parts.map((name) => part(store, name, 2)), playing: () => null, identity: noIdentity });
  await next.finishLeft();
  assert.deepEqual(await left(store, 'owner1'), []);
  assert.equal(await store.get(NOTE), undefined);
  assert.equal((await left(store, 'owner2')).length, 6, "control: another player's data stays");
});

test('a note that names the player who plays now keeps its data and stays on the note until the data is erased', async () => {
  const store = faultyStore(memoryStore());
  await seed(store, ['events'], 'owner1', 2);
  await store.set(NOTE, ['owner1']);
  const erasure = new Erasure({ clientId: 'buried.test.web', store, fence: async () => true, owners: [part(store, 'events', 2)], playing: () => 'owner1', identity: noIdentity });
  await erasure.finishLeft();
  assert.equal((await left(store, 'owner1')).length, 2, 'the data of a player who plays is not touched');
  assert.deepEqual(await store.get(NOTE), ['owner1'], 'the note goes only when the data is gone');
});

test('a deleted account whose economy key the store refuses once is erased at the next launch, and a new guest of the same device keeps its data', async () => {
  const server = new FakeServer();
  const store = faultyStore(memoryStore());
  guestRoutes(server, A);
  server.on('POST', '/v1/events', () => ({ json: { batchId: 'b', accepted: [], duplicate: [], rejected: [], retry: [], telemetry: true } }));
  server.on('GET', '/v1/me/economy', () => ({
    json: { enabled: true, capacity: 3, slots: [], pending: [], wallets: [{ currency: 'token', balance: '1' }], owned: [], season: null, purchaseBan: false, serverTime: new Date().toISOString() },
  }));
  const krtu = await Krtuworks.initialize(options(server, { store }));
  await krtu.signInAsGuest(TERMS);
  await krtu.ready();
  krtu.track('screen_view', { screen: 'a' });
  await krtu.economy.inventory();
  await store.set(`${CLIENT}:economy:${A}:flights`, [{ seq: 1 }]);
  await store.set(`${CLIENT}:economy:${A}:pending`, [{ id: 'x' }]);
  assert.ok((await store.keys(`${CLIENT}:economy:${A}`)).length >= 3, 'control: the economy part holds several keys before the account goes');

  store.failOnce((op, key) => op === 'delete' && key === `${CLIENT}:economy:${A}`);
  server.on('POST', '/v1/events', () => refusal(401, 'account_deleted'));
  krtu.track('screen_view', { screen: 'b' });
  await krtu.flush().catch(() => undefined);
  for (let i = 0; i < 200 && krtu.player; i += 1) await new Promise((r) => setTimeout(r, 20));
  assert.equal(krtu.player, null);
  await krtu.ready();
  assert.deepEqual(await store.keys(`${CLIENT}:economy:${A}`), [`${CLIENT}:economy:${A}`], 'only the refused key is left of the economy part');
  assert.deepEqual(await store.get(NOTE), [A], 'and the note says so');
  await krtu.shutdown();

  // The next launch: the same person signs in again and is a new subject (the stand-in server knows no key of the earlier guest, so the device makes a new one).
  for (const key of await store.keys(`${CLIENT}:deviceKey`)) await store.delete(key);
  guestRoutes(server, B);
  server.on('POST', '/v1/events', () => ({ json: { batchId: 'b', accepted: [], duplicate: [], rejected: [], retry: [], telemetry: true } }));
  const again = await Krtuworks.initialize(options(server, { store }));
  await again.signInAsGuest(TERMS);
  await again.ready();
  await store.set(`${CLIENT}:economy:${B}:flights`, [{ seq: 2 }]);
  await again.shutdown();
  const third = await Krtuworks.initialize(options(server, { store }));
  await third.ready();
  assert.deepEqual(await store.keys(`${CLIENT}:economy:${A}`), [], 'the launch finished the erasure');
  assert.equal(await store.get(NOTE), undefined, 'and the note went');
  assert.deepEqual(await store.get(`${CLIENT}:economy:${B}:flights`), [{ seq: 2 }], 'the new subject of the same person is not erased');
  await third.shutdown();
});

/** A store that refuses the calls `deny` names, for as long as it names them. */
function refusingStore(base: KrtuStore): KrtuStore & { deny: (op: 'get' | 'set' | 'delete' | 'keys', key: string) => boolean } {
  const store = {
    deny: (_op: 'get' | 'set' | 'delete' | 'keys', _key: string) => false,
    async get<T>(key: string) {
      if (store.deny('get', key)) throw new Error('refused');
      return base.get<T>(key);
    },
    async set(key: string, value: unknown) {
      if (store.deny('set', key)) throw new Error('refused');
      await base.set(key, value);
    },
    async delete(key: string) {
      if (store.deny('delete', key)) throw new Error('refused');
      await base.delete(key);
    },
    async keys(prefix: string) {
      if (store.deny('keys', prefix)) throw new Error('refused');
      return base.keys(prefix);
    },
  };
  return store as never;
}

const TOKENS = `${CLIENT}:tokens`;
const FLIGHTS = `${CLIENT}:economy:${A}:flights`;

async function signedInGuest(store: KrtuStore, server: FakeServer) {
  guestRoutes(server, A);
  const krtu = await Krtuworks.initialize(options(server, { store }));
  await krtu.signInAsGuest(TERMS);
  await krtu.ready();
  const changes: IdentityChange[] = [];
  krtu.onIdentityChange((c) => changes.push(c));
  return { krtu, changes };
}

async function deletedTold(krtu: Krtuworks, server: FakeServer): Promise<void> {
  server.on('POST', '/v1/events', () => refusal(401, 'account_deleted'));
  krtu.track('screen_view', { screen: 'b' });
  await krtu.flush().catch(() => undefined);
  for (let i = 0; i < 200 && krtu.player; i += 1) await new Promise((r) => setTimeout(r, 20));
  await krtu.ready();
}

test('a deleted account whose note the store refuses keeps its identity on the device until the note or the erasure is done: the next launch is told again and erases (control: a store that takes the note drops the identity at once)', async () => {
  for (const noteRefused of [true, false]) {
    const server = new FakeServer();
    const store = refusingStore(memoryStore());
    const { krtu, changes } = await signedInGuest(store, server);
    await store.set(FLIGHTS, [{ seq: 1 }]);
    store.deny = (op, key) => (noteRefused && key === NOTE && op !== 'get') || (op === 'delete' && key === FLIGHTS);
    await deletedTold(krtu, server);
    assert.equal(krtu.player, null, 'the session ended either way');
    assert.deepEqual(changes.filter((c) => c.type === 'signed_out').map((c) => (c as { subject?: string }).subject), [A], 'the game is told once');
    const note = await store.get<string[]>(NOTE);
    const tokens = await store.get(TOKENS);
    assert.ok(note !== undefined || tokens !== undefined, 'the note or the identity is on the device');
    if (noteRefused) {
      assert.equal(note, undefined);
      assert.ok(tokens, 'the identity stays, so that the next launch is told again');
    } else {
      assert.deepEqual(note, [A]);
      assert.equal(tokens, undefined, 'control: with the note written the identity goes');
    }
    assert.ok(await store.get(FLIGHTS), 'the part the store refused is still there');
    await krtu.shutdown();

    // The next launch (the process ended before the erasure was done): the store works.
    store.deny = () => false;
    const again = await Krtuworks.initialize(options(server, { store }));
    await again.ready();
    if (noteRefused) {
      assert.equal(again.player?.subject, A, 'the launch loads the stored identity');
      await deletedTold(again, server);
    }
    await again.ready();
    assert.equal(again.player, null);
    assert.equal(await store.get(FLIGHTS), undefined, 'the erasure is finished');
    assert.equal(await store.get(NOTE), undefined);
    assert.equal(await store.get(TOKENS), undefined);
    await again.shutdown();
  }
});

test('a store that refuses the note for a while and recovers: the note is written in the same launch while parts are left (control: a refusal that goes on leaves the identity)', async () => {
  for (const recovers of [true, false]) {
    const server = new FakeServer();
    const store = refusingStore(memoryStore());
    const { krtu } = await signedInGuest(store, server);
    await store.set(FLIGHTS, [{ seq: 1 }]);
    let refused = 0;
    store.deny = (op, key) => {
      if (op === 'delete' && key === FLIGHTS) return true;
      if (op === 'set' && key === NOTE && (!recovers || refused < 1)) {
        refused += 1;
        return true;
      }
      return false;
    };
    await deletedTold(krtu, server);
    if (recovers) assert.deepEqual(await store.get(NOTE), [A], 'the note was written again once the store took it');
    else assert.ok(await store.get(TOKENS), 'control: a store that never takes the note leaves the identity');
    await krtu.shutdown();
  }
});

test('an erasure asked again after a failed one on the same instance does the work again (a store that answers at once)', async () => {
  const store = faultyStore(memoryStore());
  await seed(store, ['events'], 'owner1', 2);
  store.failOnce((op, key) => op === 'delete' && key === 'events:owner1:1');
  const erasure = new Erasure({ clientId: 'buried.test.web', store, fence: async () => true, owners: [part(store, 'events', 2)], playing: () => null, identity: noIdentity });
  await erasure.erase('owner1');
  assert.deepEqual(await left(store, 'owner1'), ['events:owner1:1']);
  await erasure.erase('owner1');
  assert.deepEqual(await left(store, 'owner1'), [], 'the second ask erased what the first left');
  assert.equal(await store.get(NOTE), undefined);
});

/** Signs the account `sub` in over the player who plays now (the web sign-in). */
async function signInAccount(krtu: Krtuworks, server: FakeServer, sub: string): Promise<void> {
  const q = new URL(await krtu.signInUrl()).searchParams;
  const answer = tokenAnswer(sub, { nonce: q.get('nonce') });
  server.on('POST', '/oidc/token', () => ({ json: answer }));
  await krtu.completeSignIn(`https://play.example/callback?code=c&state=${q.get('state')}`);
}

const identityOf = (krtu: Krtuworks) => (krtu as unknown as { p: { identity: { storedTokens(): Promise<unknown> } } }).p.identity;

test('another account signing in right after a deleted one whose note the store refuses never destroys the only trace of the deleted one (control: a store that takes the note)', async () => {
  for (const noteRefused of [true, false]) {
    const server = new FakeServer();
    const store = refusingStore(memoryStore());
    const { krtu } = await signedInGuest(store, server);
    await store.set(FLIGHTS, [{ seq: 1 }]);
    store.deny = (op, key) => (noteRefused && key === NOTE && op !== 'get') || (op === 'delete' && key === FLIGHTS);
    await deletedTold(krtu, server);
    assert.equal(krtu.player, null);
    await signInAccount(krtu, server, B);
    assert.equal(krtu.player?.subject, B, 'the new player plays either way');
    const traceOf = async () => ((await store.get<string[]>(NOTE)) ?? []).includes(A) || (await store.get<{ subject: string }>(TOKENS))?.subject === A;
    assert.ok(await traceOf(), 'the note or the identity of the deleted account is on the device');
    if (!noteRefused) assert.deepEqual(await store.get(NOTE), [A]);

    // The store recovers: the next write of the tokens takes the note and the new player's tokens.
    store.deny = (op, key) => op === 'delete' && key === FLIGHTS;
    await identityOf(krtu).storedTokens();
    assert.deepEqual(await store.get(NOTE), [A], 'the note is written once the store takes it');
    assert.equal((await store.get<{ subject: string }>(TOKENS))?.subject, B, 'and the new player is stored');
    await krtu.shutdown();

    store.deny = () => false;
    const again = await Krtuworks.initialize(options(server, { store }));
    await again.ready();
    assert.equal(again.player?.subject, B);
    assert.equal(await store.get(FLIGHTS), undefined, 'the next launch erased the data of the deleted account');
    assert.equal(await store.get(NOTE), undefined);
    await again.shutdown();
  }
});

test('a note written while the old identity cannot be removed: the next launch never plays that subject, and the note stays until every part is erased (control: a stored player who is not on the note plays)', async () => {
  const server = new FakeServer();
  const store = refusingStore(memoryStore());
  const { krtu } = await signedInGuest(store, server);
  await store.set(FLIGHTS, [{ seq: 1 }]);
  store.deny = (op, key) => (op === 'delete' && (key === TOKENS || key === FLIGHTS));
  await deletedTold(krtu, server);
  assert.deepEqual(await store.get(NOTE), [A]);
  assert.ok(await store.get(TOKENS), 'the store refused to remove the identity');
  await krtu.shutdown();

  const second = await Krtuworks.initialize(options(server, { store }));
  await second.ready();
  assert.equal(second.player, null, 'the subject on the note is not a player');
  assert.deepEqual(await store.get(NOTE), [A], 'a part is left: the note stays');
  assert.ok(await store.get(FLIGHTS));
  await second.shutdown();

  store.deny = () => false;
  const third = await Krtuworks.initialize(options(server, { store }));
  await third.ready();
  assert.equal(third.player, null);
  assert.equal(await store.get(FLIGHTS), undefined);
  assert.equal(await store.get(NOTE), undefined, 'the note went with the last part');
  assert.equal(await store.get(TOKENS), undefined);
  await third.shutdown();

  const control = refusingStore(memoryStore());
  const kept = await signedInGuest(control, new FakeServer());
  await kept.krtu.shutdown();
  const relaunch = await Krtuworks.initialize(options(new FakeServer(), { store: control }));
  assert.equal(relaunch.player?.subject, A, 'control: a stored player the note does not name plays');
  await relaunch.shutdown();
});

test('a store whose refusals are thrown at once, not as a rejected promise, is kept to the same rule', async () => {
  const server = new FakeServer();
  const base = refusingStore(memoryStore());
  const store: KrtuStore = {
    get: (key) => base.get(key),
    keys: (prefix) => base.keys(prefix),
    set: (key, value) => {
      if (base.deny('set', key)) throw new Error('refused');
      return base.set(key, value);
    },
    delete: (key) => {
      if (base.deny('delete', key)) throw new Error('refused');
      return base.delete(key);
    },
  };
  const { krtu } = await signedInGuest(store, server);
  base.deny = (op, key) => key === NOTE && op !== 'get';
  await deletedTold(krtu, server);
  await signInAccount(krtu, server, B);
  assert.equal(krtu.player?.subject, B);
  assert.equal((await store.get<{ subject: string }>(TOKENS))?.subject, A, 'the identity of the deleted account is still the only trace');
  base.deny = () => false;
  await identityOf(krtu).storedTokens();
  assert.deepEqual(await store.get(NOTE), [A]);
  await krtu.shutdown();
});

/** A deleted guest A whose stored tokens the store will not remove: the note is written, every owner part is erased, the identity is the one trace left. */
async function deletedWithStuckTokens(store: ReturnType<typeof refusingStore>, server: FakeServer): Promise<void> {
  const { krtu } = await signedInGuest(store, server);
  await store.set(FLIGHTS, [{ seq: 1 }]);
  store.deny = (op, key) => op === 'delete' && key === TOKENS;
  await deletedTold(krtu, server);
  assert.equal(krtu.player, null);
  await krtu.shutdown();
  assert.equal((await store.get<{ subject: string }>(TOKENS))?.subject, A, 'the store kept the identity');
  assert.equal(await store.get(FLIGHTS), undefined, 'every owner part is erased');
  assert.deepEqual(await store.get(NOTE), [A], 'so the note stays: the identity is the last part');
}

test('only the removal of the stored identity fails: the note stays, no launch plays the deleted subject, and the note goes with the identity (control: a healthy launch of another subject plays)', async () => {
  const server = new FakeServer();
  const store = refusingStore(memoryStore());
  await deletedWithStuckTokens(store, server);

  // A launch whose removal of the identity fails again: not the player, note stays.
  const stuck = await Krtuworks.initialize(options(server, { store }));
  await stuck.ready();
  assert.equal(stuck.player, null);
  assert.deepEqual(await store.get(NOTE), [A]);
  assert.equal(await identityOf(stuck).storedTokens(), null, 'a refresh never reads it back');
  await stuck.shutdown();

  store.deny = () => false;
  const healthy = await Krtuworks.initialize(options(server, { store }));
  await healthy.ready();
  assert.equal(healthy.player, null, 'never published as the player');
  assert.equal(await store.get(TOKENS), undefined);
  assert.equal(await store.get(NOTE), undefined, 'the note went with the identity');
  await healthy.shutdown();
});

test('the note cannot be read at a launch: the stored identity named by it is not the player and is left as it is', async () => {
  const server = new FakeServer();
  const store = refusingStore(memoryStore());
  await deletedWithStuckTokens(store, server);

  store.deny = (op, key) => op === 'get' && key === NOTE;
  const blind = await Krtuworks.initialize(options(server, { store }));
  await blind.ready();
  assert.equal(blind.player, null);
  assert.equal(await identityOf(blind).storedTokens(), null, 'a refresh never reads it back');
  await blind.shutdown();
  store.deny = () => false;
  assert.equal((await store.get<{ subject: string }>(TOKENS))?.subject, A, 'nothing was removed on a guess');
  assert.deepEqual(await store.get(NOTE), [A]);

  const healthy = await Krtuworks.initialize(options(server, { store }));
  await healthy.ready();
  assert.equal(healthy.player, null);
  assert.equal(await store.get(TOKENS), undefined);
  assert.equal(await store.get(NOTE), undefined);
  await healthy.shutdown();
});

test('another player signs in at a launch that cannot remove the deleted identity: the new record is kept and the note goes at the next healthy launch', async () => {
  const server = new FakeServer();
  const store = refusingStore(memoryStore());
  await deletedWithStuckTokens(store, server);

  store.deny = (op, key) => op === 'delete' && key === TOKENS;
  const krtu = await Krtuworks.initialize(options(server, { store }));
  await krtu.ready();
  assert.equal(krtu.player, null);
  await signInAccount(krtu, server, B);
  assert.equal(krtu.player?.subject, B);
  assert.equal((await store.get<{ subject: string }>(TOKENS))?.subject, B, 'the new record replaced the old identity');
  await krtu.shutdown();

  store.deny = () => false;
  const again = await Krtuworks.initialize(options(server, { store }));
  await again.ready();
  assert.equal(again.player?.subject, B, 'the new player plays, the deleted one never');
  assert.equal(await store.get(NOTE), undefined);
  assert.equal((await store.get<{ subject: string }>(TOKENS))?.subject, B);
  await again.shutdown();
});
