import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Krtuworks } from '../src/client.js';
import { ownedInJsonKey, ownerOfKey, ownerOfWrite, UPLOAD_ORDER_FAMILY } from '../src/ownerKeys.js';
import { memoryStore, type KrtuStore } from '../src/store.js';
import { FakeServer, guestRoutes, options, type Reply } from './fakeServer.js';

const A = 'pw_guest_aaaaaaaaaaaa';
const B = 'pw_guest_bbbbbbbbbbbb';
const CLIENT = 'buried.test.web';
const P = `krtu:${CLIENT}:`;
const NOTE = `${P}erasing`;
const TERMS = { birthDate: '2000-01-01', acceptedTerms: 'TERMS:v1 PRIVACY:v2' };
const refusal = (status: number, code: string): Reply => ({ status, json: { error: { code, message: code } } });
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const lane = (owner: string) => `${P}${UPLOAD_ORDER_FAMILY}${JSON.stringify([owner, 's', null])}`;
const bytes = new TextEncoder().encode('save');
const queue = (dropped: number) => ({ pending: [], batch: null, dropped, reported: 1 });

/** A store that refuses the calls `match` names, `times` times in all. */
function refusing(base: KrtuStore, match: (op: string, key: string) => boolean, times: number) {
  let left = times;
  const check = (op: string, key: string) => {
    if (left > 0 && match(op, key)) {
      left -= 1;
      throw new Error('the store refused');
    }
  };
  return {
    async get<T>(key: string) {
      check('get', key);
      return base.get<T>(key);
    },
    async set(key: string, value: unknown) {
      check('set', key);
      await base.set(key, value);
    },
    async delete(key: string) {
      check('delete', key);
      await base.delete(key);
    },
    async keys(prefix: string) {
      return base.keys(prefix);
    },
  } satisfies KrtuStore;
}

const STEPS: Array<{ name: string; match: (op: string, key: string) => boolean; times: number; finishesAtOnce: boolean }> = [
  { name: 'the permanent mark, refused once (the second try in the same launch takes it)', match: (op, key) => op === 'set' && key.startsWith(`${P}erased:`), times: 1, finishesAtOnce: true },
  { name: 'the permanent mark, refused for the whole launch', match: (op, key) => op === 'set' && key.startsWith(`${P}erased:`), times: 2, finishesAtOnce: false },
  { name: 'the note', match: (op, key) => op === 'set' && key === NOTE, times: 1, finishesAtOnce: true },
  { name: 'the announcements of the player', match: (op, key) => op === 'delete' && key === `${P}announcements:${A}`, times: 1, finishesAtOnce: false },
  { name: 'the save counter of the player', match: (op, key) => op === 'delete' && key === lane(A), times: 1, finishesAtOnce: false },
  { name: 'the stored identity of the player', match: (op, key) => op === 'delete' && key.endsWith(':tokens'), times: 1, finishesAtOnce: false },
];

async function deletedByServer(krtu: Krtuworks, server: FakeServer): Promise<void> {
  server.on('POST', '/v1/events', () => refusal(401, 'account_deleted'));
  krtu.track('screen_view', { screen: 'x' });
  await krtu.flush().catch(() => undefined);
  for (let i = 0; i < 200 && krtu.player; i += 1) await wait(20);
  await krtu.ready();
}

const leftOf = async (store: KrtuStore, subject: string) => {
  const out: string[] = [];
  for (const key of await store.keys(P)) {
    if (key.endsWith(':tokens') || key.includes(':launch:')) continue;
    if (key.includes(subject) || JSON.stringify(await store.get(key), (_k, v) => (v instanceof Uint8Array ? 'bytes' : v)).includes(subject)) out.push(key);
  }
  return out;
};

for (const step of STEPS) {
  test(`an erasure whose write of ${step.name} fails once: the erasure is not finished until the mark is in, a late write of a second client is gone after the next start, other players and anonymous data stay`, async () => {
    const server = new FakeServer();
    server.offline.add('/v1/apps/buried/files/s');
    const base = memoryStore();
    guestRoutes(server, A);
    let armed = false;
    const guarded = refusing(base, (op, key) => armed && step.match(op, key), step.times);
    const first = await Krtuworks.initialize(options(server, { store: guarded }));
    await first.signInAsGuest(TERMS);
    await first.ready();
    await first.files.save('s', bytes, { base: null }).catch(() => undefined);
    await base.set(`${P}events:${B}`, queue(2));
    await base.set(lane(B), 3);
    await base.set(`${P}events:anon`, queue(4));
    assert.ok(await base.get(lane(A)), 'the player has a save counter on the device');
    armed = true;
    await deletedByServer(first, server);
    armed = false;
    const markWritten = (await base.keys(`${P}erased:`)).length === 1;
    const noteKept = ((await base.get<string[]>(NOTE)) ?? []).includes(A);
    if (step.finishesAtOnce) {
      assert.equal(noteKept, false, 'the erasure finished in this launch: no note');
      assert.equal(markWritten, true);
    } else if (step.name.includes('mark')) {
      assert.equal(markWritten, false, 'the mark was refused both times');
      assert.equal(noteKept, true, 'and the note stays, so the next start does it again');
    }
    // A second client's late write, after the erasure said what it said
    await base.set(`${P}events:${A}`, queue(5));
    await base.set(lane(A), 9);
    await first.shutdown();
    // all objects are closed; a new start
    const again = await Krtuworks.initialize(options(server, { store: base }));
    await again.ready();
    await again.shutdown();
    assert.deepEqual(await leftOf(base, A), [], 'nothing of the player is left after the new start');
    assert.equal(await base.get<string[]>(NOTE), undefined, 'the note is gone once the work is done');
    assert.equal((await base.keys(`${P}erased:`)).length, 1, 'the permanent mark is in the store');
    assert.deepEqual(await base.get(`${P}events:${B}`), queue(2), 'another player stays');
    assert.equal(await base.get(lane(B)), 3, 'and its save counter is not reset');
    assert.deepEqual(await base.get(`${P}events:anon`), queue(4), 'anonymous data stays');
  });
}

test('the save counter of a player is found by its key, in the one list of owner families: the owner is read out of the JSON, another player and a damaged key are not taken', () => {
  assert.equal(ownerOfKey(CLIENT, lane(A)), A);
  assert.equal(ownerOfWrite(CLIENT, lane(B), 4), B);
  assert.equal(ownerOfKey(CLIENT, `${P}${UPLOAD_ORDER_FAMILY}not json`), null);
  assert.equal(ownerOfKey(CLIENT, `${P}${UPLOAD_ORDER_FAMILY}${JSON.stringify(['anon', 's', null])}`), null, 'the anonymous owner is never erased');
  assert.deepEqual(ownedInJsonKey(CLIENT), [`${P}${UPLOAD_ORDER_FAMILY}`]);
});

test('a start sweeps the save counter of an erased player and leaves the counter of another player as it is (control: no mark, nothing swept)', async () => {
  const server = new FakeServer();
  guestRoutes(server, B);
  const store = memoryStore();
  await store.set(lane(A), 5);
  await store.set(lane(B), 7);
  const quiet = await Krtuworks.initialize(options(server, { store }));
  await quiet.ready();
  await quiet.shutdown();
  assert.equal(await store.get(lane(A)), 5, 'control: with no mark the counter stays');
  const marker = await Krtuworks.initialize(options(server, { store }));
  await marker.ready();
  await (marker as unknown as { p: { erased: { fence(o: string): Promise<boolean> } } }).p.erased.fence(A);
  await marker.shutdown();
  const next = await Krtuworks.initialize(options(server, { store }));
  await next.ready();
  await next.shutdown();
  assert.equal(await store.get(lane(A)), undefined);
  assert.equal(await store.get(lane(B)), 7);
});

/** A store whose first write of the permanent mark is refused and whose second one waits for `between`: a second client finishes a write in that gap. */
function markGap(base: KrtuStore, between: () => Promise<void>) {
  let marks = 0;
  return {
    get: <T>(key: string) => base.get<T>(key),
    delete: (key: string) => base.delete(key),
    keys: (prefix: string) => base.keys(prefix),
    async set(key: string, value: unknown) {
      if (key.startsWith(`${P}erased:`)) {
        marks += 1;
        if (marks === 1) throw new Error('the store refused');
        if (marks === 2) await between();
      }
      await base.set(key, value);
    },
  } satisfies KrtuStore;
}

for (const restart of [false, true]) {
  test(`a write another client completes between the two writes of the permanent mark is erased once the mark is in${restart ? ', and stays erased after a restart' : ' (store checked directly, before any restart)'}; another player's queue survives`, async () => {
    const server = new FakeServer();
    guestRoutes(server, A);
    const base = memoryStore();
    let gap = false;
    const first = await Krtuworks.initialize(
      options(server, {
        store: markGap(base, async () => {
          gap = true;
          await base.set(`${P}events:${A}`, queue(5));
          await base.set(lane(A), 9);
        }),
      }),
    );
    await first.signInAsGuest(TERMS);
    await first.ready();
    await base.set(`${P}events:${B}`, queue(2));
    await base.set(lane(B), 3);
    await deletedByServer(first, server);
    assert.equal(gap, true, 'the second client wrote between the two attempts');
    assert.equal((await base.keys(`${P}erased:`)).length, 1, 'the mark is in the store');
    assert.deepEqual(await leftOf(base, A), [], 'nothing of the erased player is left, before any restart');
    assert.equal(await base.get<string[]>(NOTE), undefined, 'the note is closed');
    assert.deepEqual(await base.get(`${P}events:${B}`), queue(2), 'control: the queue of the other player survives');
    assert.equal(await base.get(lane(B)), 3, 'control: its save counter survives');
    await first.shutdown();
    if (restart) {
      const again = await Krtuworks.initialize(options(server, { store: base }));
      await again.ready();
      await again.shutdown();
      assert.deepEqual(await leftOf(base, A), []);
      assert.deepEqual(await base.get(`${P}events:${B}`), queue(2));
    }
  });
}
