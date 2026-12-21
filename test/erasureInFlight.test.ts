import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Krtuworks } from '../src/client.js';
import { memoryStore, type KrtuStore } from '../src/store.js';
import { FakeServer, guestRoutes, options, type Reply } from './fakeServer.js';

const A = 'pw_guest_aaaaaaaaaaaa';
const B = 'pw_guest_bbbbbbbbbbbb';
const CLIENT = 'krtu:buried.test.web';
const NOTE = `${CLIENT}:erasing`;
const TERMS = { birthDate: '2000-01-01', acceptedTerms: 'TERMS:v1 PRIVACY:v2' };
const refusal = (status: number, code: string): Reply => ({ status, json: { error: { code, message: code } } });
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A store that holds the calls `hold` names until the test lets them go. */
function gatedStore(base: KrtuStore) {
  let gate: { match: (op: string, key: string) => boolean; open: Promise<void>; release: () => void; reached: () => void; arrived: Promise<void> } | null = null;
  const pass = async (op: string, key: string) => {
    if (gate?.match(op, key)) {
      gate.reached();
      await gate.open;
    }
  };
  return Object.assign(
    {
      async get<T>(key: string) {
        await pass('get', key);
        return base.get<T>(key);
      },
      async set(key: string, value: unknown) {
        await pass('set', key);
        await base.set(key, value);
      },
      async delete(key: string) {
        await base.delete(key);
      },
      async keys(prefix: string) {
        return base.keys(prefix);
      },
    },
    {
      /** Holds the first call that matches; resolves `arrived` when one is held. */
      hold(match: (op: string, key: string) => boolean) {
        let release!: () => void;
        let reached!: () => void;
        const open = new Promise<void>((r) => (release = r));
        const arrived = new Promise<void>((r) => (reached = r));
        gate = { match, open, release, reached, arrived };
        return { arrived, release: () => release() };
      },
    },
  );
}

async function guest(store: KrtuStore, server: FakeServer, subject = A) {
  guestRoutes(server, subject);
  const krtu = await Krtuworks.initialize(options(server, { store }));
  await krtu.signInAsGuest(TERMS);
  await krtu.ready();
  return krtu;
}

/** The server tells the player's account is gone; waits until the player left. */
async function deleted(krtu: Krtuworks, server: FakeServer): Promise<void> {
  server.on('POST', '/v1/events', () => refusal(401, 'account_deleted'));
  krtu.track('screen_view', { screen: 'x' });
  await krtu.flush().catch(() => undefined);
  for (let i = 0; i < 200 && krtu.player; i += 1) await wait(20);
  await krtu.ready();
}

async function ofSubject(store: KrtuStore, subject: string): Promise<string[]> {
  const out: string[] = [];
  for (const key of await store.keys('')) {
    if (key.includes(subject) || JSON.stringify(await store.get(key), (_k, v) => (v instanceof Uint8Array ? 'bytes' : v)).includes(subject)) out.push(key);
  }
  return out.filter((k) => !k.endsWith(':tokens'));
}

const bytes = new TextEncoder().encode('save');
const files = (server: FakeServer) => server.onPrefix('PUT', '/v1/apps/buried/files', () => ({ status: 201, json: { file: { id: 'fv_1', slot: 's' } } }));

const POINTS: Array<{ name: string; match: (op: string, key: string) => boolean }> = [
  { name: 'write', match: (op, key) => op === 'set' && key.startsWith(`${CLIENT}:upload:`) },
  { name: 'seq', match: (op, key) => op === 'set' && key.startsWith(`${CLIENT}:uploadOrder:`) },
];

test('a save held at its write or its number when the account is erased leaves nothing of the player', async () => {
  for (const point of POINTS) {
    const server = new FakeServer();
    files(server);
    const store = gatedStore(memoryStore());
    const krtu = await guest(store, server);
    const held = store.hold(point.match);
    const saving = krtu.files.save('s', bytes, { base: null }).then(() => 'saved', (e: { code: string }) => e.code);
    await held.arrived;
    const erasing = deleted(krtu, server);
    await wait(60);
    held.release();
    await erasing;
    assert.equal(await saving, 'account_deleted', point.name);
    await krtu.shutdown();
    assert.deepEqual(await ofSubject(store, A), [], `${point.name}: no key of the player is left`);
    assert.equal(await store.get(NOTE), undefined);
    const again = await Krtuworks.initialize(options(server, { store }));
    await again.ready();
    assert.deepEqual(await ofSubject(store, A), [], `${point.name}: and none comes back after a restart`);
    await again.shutdown();
  }
});

test('a save held at the digest when the account is erased is not written', async () => {
  const server = new FakeServer();
  files(server);
  const store = memoryStore();
  const krtu = await guest(store, server);
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let reached!: () => void;
  const arrived = new Promise<void>((r) => (reached = r));
  const real = globalThis.crypto.subtle.digest.bind(globalThis.crypto.subtle);
  let holdOnce = true;
  Object.defineProperty(globalThis.crypto.subtle, 'digest', {
    configurable: true,
    value: async (algorithm: AlgorithmIdentifier, data: BufferSource) => {
      if (holdOnce) {
        holdOnce = false;
        reached();
        await gate;
      }
      return real(algorithm, data);
    },
  });
  try {
    const saving = krtu.files.save('s', bytes, { base: null }).then(() => 'saved', (e: { code: string }) => e.code);
    await arrived;
    const erasing = deleted(krtu, server);
    await wait(60);
    release();
    await erasing;
    assert.equal(await saving, 'account_deleted');
  } finally {
    Object.defineProperty(globalThis.crypto.subtle, 'digest', { configurable: true, value: real });
  }
  assert.deepEqual(await ofSubject(store, A), []);
  await krtu.shutdown();
});

test('control: a save held at the write of a player who is not erased lands and is sent', async () => {
  const server = new FakeServer();
  files(server);
  const store = gatedStore(memoryStore());
  const krtu = await guest(store, server);
  const held = store.hold((op, key) => op === 'set' && key.startsWith(`${CLIENT}:upload:`));
  const saving = krtu.files.save('s', bytes, { base: null }).then(() => 'saved', (e: { code: string }) => e.code);
  await held.arrived;
  held.release();
  assert.equal(await saving, 'saved');
  assert.equal(server.calls.filter((c) => c.method === 'PUT').length, 1);
  await krtu.shutdown();
});

test('an event held while it is persisted when the account is erased is not kept', async () => {
  const server = new FakeServer();
  const store = gatedStore(memoryStore());
  const krtu = await guest(store, server);
  const held = store.hold((op, key) => op === 'set' && key.startsWith(`${CLIENT}:events:`));
  krtu.track('screen_view', { screen: 'held' });
  const persisting = krtu.flush().catch(() => undefined);
  await held.arrived;
  const erasing = deleted(krtu, server);
  await wait(60);
  held.release();
  await erasing;
  await persisting;
  assert.deepEqual(await ofSubject(store, A), []);
  await krtu.shutdown();
});

test('a save on its way to the server when the account is erased leaves no mark of the player behind', async () => {
  const server = new FakeServer();
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let reached!: () => void;
  const arrived = new Promise<void>((r) => (reached = r));
  server.onPrefix('PUT', '/v1/apps/buried/files', async () => {
    reached();
    await gate;
    return { status: 201, json: { file: { id: 'fv_1', slot: 's' } } };
  });
  const store = memoryStore();
  const krtu = await guest(store, server);
  const saving = krtu.files.save('s', bytes, { base: null }).then(() => 'saved', (e: { code: string }) => e.code);
  await arrived;
  await deleted(krtu, server);
  release();
  await saving;
  await wait(40);
  assert.deepEqual(await ofSubject(store, A), []);
  assert.deepEqual((await store.keys(`${CLIENT}:upload`)), [], 'not even the mark that the save was sent');
  await krtu.shutdown();
});

test('the next player of the same device keeps a save of the same name (the fence belongs to the erased subject)', async () => {
  const server = new FakeServer();
  files(server);
  const store = memoryStore();
  const krtu = await guest(store, server);
  await deleted(krtu, server);
  for (const key of await store.keys(`${CLIENT}:deviceKey`)) await store.delete(key);
  guestRoutes(server, B);
  server.offline.add('/v1/apps/buried/files/s');
  const next = await Krtuworks.initialize(options(server, { store }));
  await next.signInAsGuest(TERMS);
  await next.ready();
  await next.files.save('s', bytes, { base: null }).catch(() => undefined);
  assert.equal((await ofSubject(store, B)).filter((k) => k.includes(':upload:')).length, 1, 'the new player\'s save of the slot "s" is queued');
  assert.deepEqual(await ofSubject(store, A), []);
  await next.shutdown();
});

test('a second client on the shared store with a save held at its write: the first one erasure leaves a mark, the held write does not survive it, and nothing of the player is left', async () => {
  const server = new FakeServer();
  server.offline.add('/v1/apps/buried/files/s');
  const base = memoryStore();
  const first = await guest(base, server);
  const gated = gatedStore(base);
  const second = await Krtuworks.initialize(options(server, { store: gated }));
  await second.ready();
  assert.equal(second.player?.subject, A, 'the second client plays the same account from the shared store');
  const held = gated.hold((op, key) => op === 'set' && key.startsWith(`${CLIENT}:upload:`));
  const saving = second.files.save('s', bytes, { base: null }).then(() => 'saved', (e: { code: string }) => e.code);
  await held.arrived;
  await deleted(first, server);
  held.release();
  await saving;
  assert.deepEqual((await ofSubject(base, A)).filter((k) => !k.includes(':launch:')), [], 'the second client\'s save did not survive the first one\'s erasure');
  await deleted(second, server);
  assert.deepEqual((await ofSubject(base, A)).filter((k) => !k.includes(':launch:')), [], 'and its own erasure leaves nothing either');
  await first.shutdown();
  await second.shutdown();
  const again = await Krtuworks.initialize(options(server, { store: base }));
  await again.ready();
  assert.deepEqual(await ofSubject(base, A), [], 'and nothing is there after a restart');
  await again.shutdown();
});
