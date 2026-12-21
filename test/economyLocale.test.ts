import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Api } from '../src/api.js';
import { Economy } from '../src/economy.js';
import { memoryStore } from '../src/store.js';

interface Held {
  locale: string | null;
  release: (balance: string, seasonKey?: string) => void;
}

const NAMES: Record<string, string> = { en: 'Winter', tr: 'Kis' };
const answer = (locale: string | null, balance: string, seasonKey = 's1') => ({
  enabled: true,
  capacity: 1,
  slots: [],
  pending: [],
  wallets: [{ currency: 'token', balance }],
  owned: [],
  season: { key: seasonKey, name: `${NAMES[locale ?? 'en']}-${seasonKey}`, startsAt: '', endsAt: '', salesOpen: true },
  purchaseBan: false,
  serverTime: '2026-12-01T00:00:00Z',
});

/** A server whose answers are held until the test lets each one go: the request is out, the answer is not back. */
function heldServer() {
  const held: Held[] = [];
  const api = {
    player: (_path: string, o: { query: { locale: string | null } }) =>
      new Promise((resolve) => {
        held.push({ locale: o.query.locale, release: (balance, seasonKey) => resolve({ json: answer(o.query.locale, balance, seasonKey) }) });
      }),
  } as unknown as Api;
  return { api, held };
}

function instance(api: Api, store: ReturnType<typeof memoryStore>, locale: string | null, owner = () => 'p1') {
  return new Economy('c1', store, api, owner, undefined, locale);
}

const flush = () => new Promise((r) => setTimeout(r, 5));

for (const order of [['en', 'tr'], ['tr', 'en']] as const) {
  test(`two reads in two languages answered ${order.join(' then ')}: the newer request's money, each call's own language`, async () => {
    const store = memoryStore();
    const { api, held } = heldServer();
    const tr = instance(api, store, 'tr');
    const en = instance(api, store, 'en');
    const first = tr.inventory(); // started first: older
    await flush();
    const second = en.inventory(); // started second: newer
    await flush();
    const byLocale = (l: string) => held.find((h) => h.locale === l)!;
    const done: Record<string, Awaited<typeof first>> = {};
    for (const l of order) {
      byLocale(l).release(l === 'tr' ? '1' : '2');
      done[l] = await (l === 'tr' ? first : second);
      await flush();
    }
    assert.equal(done.en.season?.name, 'Winter-s1');
    assert.equal(done.tr.season?.name, 'Kis-s1');
    // financial order as before: the newer request's balance is the copy's, whichever came back first
    assert.equal(done.en.wallets[0].balance, '2');
    assert.equal((await tr.keptInventory())?.wallets[0].balance, '2');
    assert.equal((await tr.keptInventory())?.season?.name, 'Kis-s1');
    assert.equal((await en.keptInventory())?.season?.name, 'Winter-s1');
    if (order[0] === 'en') assert.equal(done.tr.wallets[0].balance, '2', 'the older answer is not shown with its own older balance');
  });
}

test('two reads in the same language: the older answer never overwrites the newer, and keeps its own language (control)', async () => {
  const store = memoryStore();
  const { api, held } = heldServer();
  const a = instance(api, store, 'tr');
  const b = instance(api, store, 'tr');
  const first = a.inventory();
  await flush();
  const second = b.inventory();
  await flush();
  held[1].release('9');
  await second;
  held[0].release('1');
  const older = await first;
  assert.equal(older.wallets[0].balance, '9');
  assert.equal(older.season?.name, 'Kis-s1');
  assert.equal((await a.keptInventory())?.wallets[0].balance, '9');
});

test('a copy read in one language shows a language never read as no name, not as the other language; a later read of it fills the name (offline open)', async () => {
  const store = memoryStore();
  const { api, held } = heldServer();
  const en = instance(api, store, 'en');
  const read = en.inventory();
  await flush();
  held[0].release('5');
  await read;
  const tr = instance(api, store, 'tr');
  assert.equal((await tr.keptInventory())?.season?.name, '');
  assert.equal((await tr.keptInventory())?.wallets[0].balance, '5');
  assert.equal((await en.keptInventory())?.season?.name, 'Winter-s1');
  const second = tr.inventory();
  await flush();
  held[1].release('6');
  await second;
  assert.equal((await tr.keptInventory())?.season?.name, 'Kis-s1');
  assert.equal((await en.keptInventory())?.season?.name, 'Winter-s1', 'the other language keeps its own name beside the newer money');
  assert.equal((await en.keptInventory())?.wallets[0].balance, '6');
});

test('a name read for a season that has ended is not shown on the next season', async () => {
  const store = memoryStore();
  const { api, held } = heldServer();
  const tr = instance(api, store, 'tr');
  const en = instance(api, store, 'en');
  const trRead = tr.inventory();
  await flush();
  held[0].release('1', 's1');
  await trRead;
  const enRead = en.inventory();
  await flush();
  held[1].release('2', 's2');
  await enRead;
  assert.equal((await tr.keptInventory())?.season?.key, 's2');
  assert.equal((await tr.keptInventory())?.season?.name, '');
});

test('another player signed in: the copy of the first player is not read for the second', async () => {
  const store = memoryStore();
  const { api, held } = heldServer();
  let who = 'p1';
  const eco = instance(api, store, 'tr', () => who);
  const read = eco.inventory();
  await flush();
  held[0].release('3');
  await read;
  who = 'p2';
  assert.equal(await eco.keptInventory(), null);
  who = 'p1';
  assert.equal((await eco.keptInventory())?.season?.name, 'Kis-s1');
});
