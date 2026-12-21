import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { Krtuworks } from '../src/client.js';
import { MODULES } from '../src/config.js';
import { PURCHASE_STATUSES, inventoryOf, purchaseOf } from '../src/economy.js';
import type { StoreName } from '../src/economy/model.js';
import { KrtuworksError } from '../src/errors.js';
import { memoryStore } from '../src/store.js';
import { catalogOf } from '../src/economy/catalog.js';
import { FakeServer, guestRoutes, options } from './fakeServer.js';

const BIG = '123456789012345678901234567890123456';
const slot = (index: number, emptyVersion: string, item: string | null = null) => ({
  index,
  emptyVersion,
  state: item ? 'FILLED' : 'EMPTY',
  fillable: !item,
  item,
  instanceId: item ? '0193a000-0000-7000-8000-00000000000' + index : null,
});

function inventory(balance: string, slots = [slot(1, '0'), slot(2, '3')]) {
  return {
    enabled: true,
    capacity: 3,
    slots,
    pending: [],
    wallets: [{ currency: 'token', balance }],
    owned: [{ item: 'season-pass', scope: 's1' }],
    season: { key: 's1', startsAt: '2026-12-01T00:00:00Z', endsAt: '2027-03-01T00:00:00Z', salesOpen: true },
    purchaseBan: false,
    serverTime: new Date().toISOString(),
  };
}

const purchase = (id: string, status: string, supportUrl: string | null = null) => ({
  id,
  requestId: '0193a000-0000-7000-8000-000000000001',
  steamOrderId: '42',
  status,
  product: 'season-pass',
  name: 'Season pass',
  currency: 'USD',
  amountMinor: 499,
  currencyDecimals: 2,
  createdAt: '2026-12-01T10:00:00Z',
  failure: status === 'FAILED' ? 'steam_refused' : null,
  supportUrl,
  granted: null,
});

/**
 * A fill handler the way the server treats a fill: one commit per request id, whoever sends it and however often. A send that finds
 * the request id already taken answers the same result as a replay (the SDK sends a pending fill again from any instance that
 * shares the store, so the same request can arrive while the first is still being answered).
 */
function oncePerRequest(run: (call: any) => unknown) {
  const answers = new Map<string, Promise<{ json: any }>>();
  return async (call: any) => {
    const id = call.json.requestId as string;
    const known = answers.get(id);
    if (known) return known.then((a) => ({ json: { ...a.json, replayed: true } }));
    const fresh = Promise.resolve(run(call)) as Promise<{ json: any }>;
    answers.set(id, fresh);
    return fresh;
  };
}

async function setup(fill?: (body: any) => { status?: number; json: unknown }) {
  const server = new FakeServer();
  guestRoutes(server);
  let balance = BIG;
  server.on('GET', '/v1/me/economy', () => ({ json: inventory(balance) }));
  server.on('GET', '/v1/me/economy/catalog', () => ({
    json: {
      products: [
        {
          key: 'season-pass',
          name: 'Season pass',
          seasonBound: true,
          contents: [
            { item: 'venues', name: 'Venues', kind: 'DURABLE', qty: 1 },
            { currency: 'coin', amount: 500, name: 'Coins', kind: 'CURRENCY', qty: 1 },
          ],
          offerId: null,
          price: null,
          available: false,
          unavailable: 'platform_not_supported',
        },
      ],
      items: [{ key: 'sprint', name: 'Sprint', kind: 'INSTANCE', price: { currency: 'token', amount: 50 } }],
      serverTime: new Date().toISOString(),
    },
  }));
  server.on('GET', '/v1/me/economy/purchases', () => ({
    json: {
      purchases: [purchase('ord_aaaaaaaaaaaaaaaaaaaa', 'NOT_COMPLETED', 'mailto:support@krtuworks.com'), purchase('ord_bbbbbbbbbbbbbbbbbbbb', 'FAILED'), purchase('ord_cccccccccccccccccccc', 'ON_HOLD')],
      serverTime: new Date().toISOString(),
    },
  }));
  server.onPrefix('POST', '/v1/me/economy/slots/', (call) => {
    const answer = fill?.(call.json) ?? {
      json: { slot: slot(Number(call.path.split('/')[5]), call.json.emptyVersion, call.json.itemKey), wallet: { currency: 'token', balance: '950' }, instanceId: '0193a000-0000-7000-8000-0000000000aa', replayed: false },
    };
    if (answer.status === undefined) balance = '950';
    return answer;
  });
  const store = memoryStore();
  const krtu = await Krtuworks.initialize(options(server, { store }));
  await krtu.signInAsGuest({ birthDate: '2000-01-01', acceptedTerms: 'TERMS:v1 PRIVACY:v2' });
  await krtu.ready();
  return { server, krtu };
}

test('the inventory answers the running season of every track next to the main one; an answer without tracks reads as main alone (control)', () => {
  const season = (key: string) => ({ key, startsAt: '2026-12-01T00:00:00Z', endsAt: '2027-03-01T00:00:00Z', salesOpen: true });
  const two = inventoryOf({ ...inventory('1'), seasons: { main: season('s1'), arena: season('a1'), night: null } }, false);
  assert.equal(two.season?.key, 's1');
  assert.deepEqual(two.currentSeasons, { main: 's1', arena: 'a1', night: null });
  assert.equal(two.seasons.arena?.key, 'a1');
  assert.equal(two.seasons.night, null);
  const old = inventoryOf(inventory('1'), false);
  assert.deepEqual(old.currentSeasons, { main: 's1' });
  assert.equal(old.seasons.main?.salesOpen, true);
  const none = inventoryOf({ ...inventory('1'), season: null }, false);
  assert.deepEqual(none.currentSeasons, { main: null });
});

test('a season carries its name and theme; an answer without them reads as an empty name and no theme (control)', () => {
  const named = inventoryOf({ ...inventory('1'), season: { key: 's1', name: 'Winter', theme: 'snow', startsAt: '2026-12-01T00:00:00Z', endsAt: '2027-03-01T00:00:00Z', salesOpen: true } }, false);
  assert.equal(named.season?.name, 'Winter');
  assert.equal(named.season?.theme, 'snow');
  const old = inventoryOf(inventory('1'), false);
  assert.equal(old.season?.name, '');
  assert.equal(old.season?.theme, null);
});

test('a catalog line names what it gives instead when the item is owned, and a purchase names the item it replaced (control: lines without them)', () => {
  const catalog = catalogOf({ products: [{ key: 'pass', name: 'Pass', contents: [{ item: 'skin', name: 'Skin', kind: 'DURABLE', qty: 1, ifOwned: { currency: 'token', amount: 50, name: 'Tokens' } }, { item: 'hat', name: 'Hat', kind: 'DURABLE', qty: 1 }] }] });
  assert.deepEqual(catalog.products[0].contents[0].ifOwned, { currency: 'token', amount: 50, name: 'Tokens' });
  assert.equal(catalog.products[0].contents[1].ifOwned, null);
  const bought = purchaseOf({ ...purchase('ord_dddddddddddddddddddd', 'SUCCEEDED'), granted: [{ currency: 'token', amount: 50, insteadOf: 'skin' }, { currency: 'token', amount: 100 }] });
  assert.equal(bought.granted?.[0].insteadOf, 'skin');
  assert.equal(bought.granted?.[1].insteadOf, null);
});

test('the inventory read carries the SDK language, and none without one (control)', async () => {
  const seen: Array<string | null> = [];
  for (const locale of ['tr', undefined]) {
    const server = new FakeServer();
    guestRoutes(server);
    server.on('GET', '/v1/me/economy', (call) => {
      seen.push(call.query.get('locale'));
      return { json: inventory('1') };
    });
    const krtu = await Krtuworks.initialize(options(server, { store: memoryStore(), ...(locale ? { locale } : {}) }));
    await krtu.signInAsGuest({ birthDate: '2000-01-01', acceptedTerms: 'TERMS:v1 PRIVACY:v2' });
    await krtu.ready();
    await krtu.economy.inventory();
    await krtu.shutdown();
  }
  assert.deepEqual(seen, ['tr', null]);
});

test('the inventory keeps the balance as decimal text past any number, is kept on the device as a stale copy, and a server answer tells the listener (control: no copy before the first read)', async () => {
  const { krtu } = await setup();
  assert.equal(await krtu.economy.keptInventory(), null);
  const told: string[] = [];
  krtu.economy.onChanged((inv) => told.push(inv.wallets[0].balance));
  const fresh = await krtu.economy.inventory();
  assert.equal(fresh.stale, false);
  assert.equal(fresh.wallets[0].balance, BIG);
  assert.equal(typeof fresh.wallets[0].balance, 'string');
  assert.equal(fresh.slots[1].emptyVersion, '3');
  assert.deepEqual(told, [BIG]);
  const kept = await krtu.economy.keptInventory();
  assert.equal(kept?.stale, true);
  assert.equal(kept?.wallets[0].balance, BIG);
  await krtu.shutdown();
});

test('the catalog of a web session names why it has no offer, and the token prices of the items', async () => {
  const { krtu } = await setup();
  const catalog = await krtu.economy.catalog();
  assert.equal(catalog.products[0].unavailable, 'platform_not_supported');
  assert.equal(catalog.products[0].offerId, null);
  assert.equal(catalog.products[0].contents[0].kind, 'DURABLE');
  // an item line carries no currency (control); a currency line carries the currency and the amount
  assert.deepEqual(catalog.products[0].contents[0], { item: 'venues', name: 'Venues', kind: 'DURABLE', qty: 1, currency: null, amount: null, ifOwned: null });
  assert.deepEqual(catalog.products[0].contents[1], { item: '', name: 'Coins', kind: 'CURRENCY', qty: 1, currency: 'coin', amount: 500, ifOwned: null });
  assert.deepEqual(catalog.items[0].price, { currency: 'token', amount: 50 });
  await krtu.shutdown();
});

test('NOT_COMPLETED is its own status with the support link; FAILED has none; a status the SDK does not know is passed on as it came, not turned into FAILED', async () => {
  const { krtu } = await setup();
  const [notCompleted, failed, unknown] = await krtu.economy.purchases();
  assert.equal(notCompleted.status, 'NOT_COMPLETED');
  assert.equal(notCompleted.supportUrl, 'mailto:support@krtuworks.com');
  assert.equal(notCompleted.failure, null);
  assert.equal(failed.status, 'FAILED');
  assert.equal(failed.supportUrl, null);
  assert.equal(unknown.status, 'ON_HOLD');
  await krtu.shutdown();
});

test('a store the server names that this version does not know is passed through as it came (control: a known one is too)', async () => {
  const { krtu, server } = await setup();
  server.on('GET', '/v1/me/economy/purchases', () => ({
    json: {
      purchases: ['ATARI_SHOP', 'GOOGLE_PLAY'].map((store, i) => ({
        ...purchase(`ord_${String(i).repeat(20)}`, 'AWAITING_STORE'),
        steamOrderId: null,
        store: { store, productId: 'com.example.pass', accountToken: '0193a000-0000-4000-8000-0000000000bb' },
      })),
      serverTime: new Date().toISOString(),
    },
  }));
  const stores: StoreName[] = (await krtu.economy.purchases()).map((p) => p.store!.store);
  assert.deepEqual(stores, ['ATARI_SHOP', 'GOOGLE_PLAY']);
});

test('a mobile purchase carries its store side and a second sale its duplicate action; a web purchase has neither (control)', async () => {
  const { krtu, server } = await setup();
  server.on('GET', '/v1/me/economy/purchases', () => ({
    json: {
      purchases: [
        {
          ...purchase('ord_dddddddddddddddddddd', 'AWAITING_STORE'),
          steamOrderId: null,
          store: { store: 'APP_STORE', productId: 'com.example.pass.s2', accountToken: '0193a000-0000-4000-8000-0000000000bb' },
          duplicate: { action: 'REQUEST_REFUND', transactionId: '2000000123456' },
        },
        purchase('ord_eeeeeeeeeeeeeeeeeeee', 'COMPLETED'),
      ],
      serverTime: new Date().toISOString(),
    },
  }));
  const [mobile, web] = await krtu.economy.purchases();
  assert.equal(mobile.status, 'AWAITING_STORE');
  assert.ok(PURCHASE_STATUSES.includes('AWAITING_STORE'));
  assert.deepEqual(mobile.store, { store: 'APP_STORE', productId: 'com.example.pass.s2', accountToken: '0193a000-0000-4000-8000-0000000000bb' });
  assert.deepEqual(mobile.duplicate, { action: 'REQUEST_REFUND', transactionId: '2000000123456' });
  assert.equal(mobile.steamOrderId, null);
  assert.equal(web.steamOrderId, '42');
  assert.equal(web.store, null);
  assert.equal(web.duplicate, null);
  await krtu.shutdown();
});

test('a store-priced catalog product has no price and names its store product; a web one has neither (control)', async () => {
  const { krtu, server } = await setup();
  server.on('GET', '/v1/me/economy/catalog', () => ({
    json: {
      products: [
        { key: 'season-pass', name: 'Season pass', seasonBound: true, contents: [], offerId: 'ofr_x', price: null, priceSource: 'STORE', store: { productId: 'com.example.pass.s2' }, available: false, unavailable: 'store_sku_missing' },
        { key: 'ad-free', name: 'Ad free', seasonBound: false, contents: [], offerId: null, price: null, available: false, unavailable: 'platform_not_supported' },
      ],
      items: [],
      serverTime: new Date().toISOString(),
    },
  }));
  const [mobile, web] = (await krtu.economy.catalog()).products;
  assert.equal(mobile.price, null);
  assert.equal(mobile.priceSource, 'STORE');
  assert.deepEqual(mobile.store, { productId: 'com.example.pass.s2' });
  assert.equal(mobile.unavailable, 'store_sku_missing');
  assert.equal(web.priceSource, null);
  assert.equal(web.store, null);
  await krtu.shutdown();
});

test('a fill names the version the inventory showed and a request id; its answer updates the kept copy and tells the listener', async () => {
  const { krtu, server } = await setup();
  await krtu.economy.inventory();
  const told: string[] = [];
  krtu.economy.onChanged((inv) => told.push(inv.wallets[0].balance));
  const result = await krtu.economy.fillSlot(2, 'sprint');
  const call = server.calls.find((c) => c.path === '/v1/me/economy/slots/2/fill')!;
  assert.equal(call.json.emptyVersion, '3');
  assert.equal(call.json.itemKey, 'sprint');
  assert.match(call.json.requestId, /^[0-9a-f]{8}-[0-9a-f]{4}-7/);
  assert.equal(result.replayed, false);
  assert.equal(result.wallet?.balance, '950');
  const kept = await krtu.economy.keptInventory();
  assert.equal(kept?.slots[1].item, 'sprint');
  assert.equal(kept?.wallets[0].balance, '950');
  assert.deepEqual(told, ['950']);
  // Control: a successful fill does not read the inventory again.
  assert.equal(server.count('GET', '/v1/me/economy'), 1);
  await krtu.shutdown();
});

test('a fill without a kept copy reads the inventory first, for the version', async () => {
  const { krtu, server } = await setup();
  await krtu.economy.fillSlot(1, 'sprint');
  assert.equal(server.count('GET', '/v1/me/economy'), 1);
  assert.equal(server.calls.find((c) => c.path === '/v1/me/economy/slots/1/fill')!.json.emptyVersion, '0');
  await krtu.shutdown();
});

test('slot_version_stale reads the inventory again before the error reaches the game (control: another refusal does not)', async () => {
  let refusal = 'slot_version_stale';
  const { krtu, server } = await setup(() => ({ status: 409, json: { error: { code: refusal, message: 'x' } } }));
  await krtu.economy.inventory();
  await assert.rejects(krtu.economy.fillSlot(1, 'sprint'), (err: KrtuworksError) => err.code === 'slot_version_stale');
  assert.equal(server.count('GET', '/v1/me/economy'), 2);
  refusal = 'insufficient_funds';
  await assert.rejects(krtu.economy.fillSlot(1, 'sprint'), (err: KrtuworksError) => err.code === 'insufficient_funds');
  assert.equal(server.count('GET', '/v1/me/economy'), 2);
  await krtu.shutdown();
});

test('a slot the inventory does not have is refused on the device, nothing is sent', async () => {
  const { krtu, server } = await setup();
  await krtu.economy.inventory();
  await assert.rejects(krtu.economy.fillSlot(13, 'sprint'), TypeError);
  assert.equal(server.calls.filter((c) => c.path.startsWith('/v1/me/economy/slots/')).length, 0);
  await krtu.shutdown();
});

test('the web package has no real-money purchase start, and purchases is a module switch as on the server', async () => {
  const { krtu } = await setup();
  // @ts-expect-error a browser cannot prove a platform session: there is no purchase start in this package
  assert.equal(krtu.economy.startPurchase, undefined);
  // @ts-expect-error same for the full flow
  assert.equal(krtu.economy.purchase_flow, undefined);
  assert.ok(MODULES.includes('purchases'));
  await krtu.shutdown();
});

test('another player never sees the kept copy of the one before (control: the owner sees it)', async () => {
  const server = new FakeServer();
  guestRoutes(server);
  server.on('GET', '/v1/me/economy', () => ({ json: inventory('7') }));
  const store = memoryStore();
  const krtu = await Krtuworks.initialize(options(server, { store }));
  await krtu.signInAsGuest({ birthDate: '2000-01-01', acceptedTerms: 'TERMS:v1 PRIVACY:v2' });
  await krtu.ready();
  await krtu.economy.inventory();
  assert.equal((await krtu.economy.keptInventory())?.wallets[0].balance, '7');
  await krtu.signOut();
  assert.equal(await krtu.economy.keptInventory(), null);
  await assert.rejects(krtu.economy.inventory(), (err: KrtuworksError) => err.code === 'signed_out');
  await krtu.shutdown();
});

test('a read sent before a fill and answered after it never takes the fill back: 100, fill to 80, the late 100 is dropped (control: a read sent after the fill is taken)', async () => {
  const server = new FakeServer();
  guestRoutes(server);
  let balance = '100';
  let hold: Promise<void> | null = null;
  let slot1: ReturnType<typeof slot> | null = null;
  server.on('GET', '/v1/me/economy', async () => {
    const answer = { json: { ...inventory(balance), ...(slot1 ? { slots: [slot1, slot(2, '3')] } : {}) } };
    if (hold) await hold;
    return answer;
  });
  server.onPrefix('POST', '/v1/me/economy/slots/', (call) => {
    balance = '80';
    slot1 = slot(1, call.json.emptyVersion, call.json.itemKey);
    return { json: { slot: slot(1, call.json.emptyVersion, call.json.itemKey), wallet: { currency: 'token', balance: '80' }, instanceId: '0193a000-0000-7000-8000-0000000000aa', replayed: false } };
  });
  const krtu = await Krtuworks.initialize(options(server, { store: memoryStore() }));
  await krtu.signInAsGuest({ birthDate: '2000-01-01', acceptedTerms: 'TERMS:v1 PRIVACY:v2' });
  await krtu.ready();
  await krtu.economy.inventory();
  let release!: () => void;
  hold = new Promise((resolve) => (release = resolve));
  const late = krtu.economy.inventory();
  await new Promise((resolve) => setTimeout(resolve, 20));
  hold = null;
  await krtu.economy.fillSlot(1, 'sprint');
  assert.equal((await krtu.economy.keptInventory())?.wallets[0].balance, '80');
  release();
  const answered = await late;
  assert.equal(answered.wallets[0].balance, '80');
  assert.equal((await krtu.economy.keptInventory())?.wallets[0].balance, '80');
  assert.equal((await krtu.economy.keptInventory())?.slots[0].item, 'sprint');
  // Control: a read sent after the fill is taken.
  balance = '75';
  await krtu.economy.inventory();
  assert.equal((await krtu.economy.keptInventory())?.wallets[0].balance, '75');
  await krtu.shutdown();
});

test('two fills answered in reverse order never patch from an old copy: the older answer reads the inventory again (control: fills in order both patch)', async () => {
  const server = new FakeServer();
  guestRoutes(server);
  const gates: Array<Promise<void>> = [];
  let balance = 100;
  const slots = [slot(1, '0'), slot(2, '0')];
  server.on('GET', '/v1/me/economy', () => ({ json: { ...inventory(String(balance)), slots: slots.map((s) => ({ ...s })) } }));
  server.onPrefix('POST', '/v1/me/economy/slots/', async (call) => {
    const index = Number(call.path.split('/')[5]);
    balance -= 10;
    const answer = { slot: slot(index, call.json.emptyVersion, call.json.itemKey), wallet: { currency: 'token', balance: String(balance) }, instanceId: '0193a000-0000-7000-8000-0000000000a' + index, replayed: false };
    slots[index - 1] = answer.slot;
    const gate = gates.shift();
    if (gate) await gate;
    return { json: answer };
  });
  const krtu = await Krtuworks.initialize(options(server, { store: memoryStore() }));
  await krtu.signInAsGuest({ birthDate: '2000-01-01', acceptedTerms: 'TERMS:v1 PRIVACY:v2' });
  await krtu.ready();
  await krtu.economy.inventory();
  let releaseFirst!: () => void;
  gates.push(new Promise((resolve) => (releaseFirst = resolve)));
  const first = krtu.economy.fillSlot(1, 'sprint');
  await new Promise((resolve) => setTimeout(resolve, 20));
  await krtu.economy.fillSlot(2, 'dash');
  assert.equal((await krtu.economy.keptInventory())?.wallets[0].balance, '80');
  const readsBefore = server.count('GET', '/v1/me/economy');
  releaseFirst();
  await first;
  // The first fill's answer (balance 90) is older than the copy: it is not written; the inventory is read again.
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.ok(server.count('GET', '/v1/me/economy') >= readsBefore + 1);
  const kept = await krtu.economy.keptInventory();
  assert.equal(kept?.wallets[0].balance, '80');
  assert.deepEqual(kept?.slots.map((s) => s.item), ['sprint', 'dash']);
  // Control: two fills in order both patch, without a read.
  slots.splice(0, 2, slot(1, '1'), slot(2, '1'));
  await krtu.economy.inventory();
  const reads = server.count('GET', '/v1/me/economy');
  await krtu.economy.fillSlot(1, 'jump');
  await krtu.economy.fillSlot(2, 'kick');
  assert.equal(server.count('GET', '/v1/me/economy'), reads);
  assert.deepEqual((await krtu.economy.keptInventory())?.slots.map((s) => s.item), ['jump', 'kick']);
  await krtu.shutdown();
});

test('two fills answered in reverse order and the recovery read fails: the kept copy still holds both slots and is marked, the next fill reads first, the first successful read clears the mark (control: no mark after a clean order)', async () => {
  const server = new FakeServer();
  guestRoutes(server);
  const gates: Array<Promise<void>> = [];
  let balance = 100;
  const slots = [slot(1, '0'), slot(2, '0'), slot(3, '0'), slot(4, '0')];
  server.on('GET', '/v1/me/economy', () => ({ json: { ...inventory(String(balance)), slots: slots.map((s) => ({ ...s })) } }));
  server.onPrefix('POST', '/v1/me/economy/slots/', async (call) => {
    const index = Number(call.path.split('/')[5]);
    balance -= 20;
    const answer = { slot: slot(index, call.json.emptyVersion, call.json.itemKey), wallet: { currency: 'token', balance: String(balance) }, instanceId: '0193a000-0000-7000-8000-0000000000a' + index, replayed: false };
    slots[index - 1] = answer.slot;
    const gate = gates.shift();
    if (gate) await gate;
    return { json: answer };
  });
  const krtu = await Krtuworks.initialize(options(server, { store: memoryStore() }));
  await krtu.signInAsGuest({ birthDate: '2000-01-01', acceptedTerms: 'TERMS:v1 PRIVACY:v2' });
  await krtu.ready();
  await krtu.economy.inventory();
  let releaseFirst!: () => void;
  gates.push(new Promise((resolve) => (releaseFirst = resolve)));
  const first = krtu.economy.fillSlot(1, 'sprint');
  await new Promise((resolve) => setTimeout(resolve, 20));
  await krtu.economy.fillSlot(2, 'dash');
  server.offline.add('/v1/me/economy');
  releaseFirst();
  await first;
  await new Promise((resolve) => setTimeout(resolve, 30));
  // The recovery read failed: the copy still has the first fill's slot, and the balance is the newer answer's.
  const kept = await krtu.economy.keptInventory();
  assert.deepEqual(kept?.slots.map((s) => s.item), ['sprint', 'dash', null, null]);
  assert.equal(kept?.wallets[0].balance, '60');
  // The next fill reads the inventory first (it fails, the copy is used: a stale version would be refused without a charge).
  const reads = server.count('GET', '/v1/me/economy');
  await krtu.economy.fillSlot(3, 'jump');
  assert.ok(server.count('GET', '/v1/me/economy') > reads, 'the marked copy is read before the next fill');
  // A fill taken while the read keeps failing leaves the mark: the one after reads first again.
  const readsAgain = server.count('GET', '/v1/me/economy');
  await krtu.economy.fillSlot(4, 'spin');
  assert.ok(server.count('GET', '/v1/me/economy') > readsAgain, 'the mark stays until a read is taken');
  server.offline.delete('/v1/me/economy');
  await krtu.economy.inventory();
  // The mark is cleared by a read taken: a fill after it does not read first.
  const after = server.count('GET', '/v1/me/economy');
  slots[0] = slot(1, '1');
  await krtu.economy.inventory();
  await krtu.economy.fillSlot(1, 'kick');
  assert.equal(server.count('GET', '/v1/me/economy'), after + 1);
  await krtu.shutdown();
});

test('a fill answered late does not write its slot over a slot that has changed since (control: the test before writes the unchanged slot)', async () => {
  const server = new FakeServer();
  guestRoutes(server);
  const gates: Array<Promise<void>> = [];
  let balance = 100;
  let slots = [slot(1, '0'), slot(2, '0')];
  server.on('GET', '/v1/me/economy', () => ({ json: { ...inventory(String(balance)), slots: slots.map((s) => ({ ...s })) } }));
  server.onPrefix('POST', '/v1/me/economy/slots/', async (call) => {
    const index = Number(call.path.split('/')[5]);
    balance -= 10;
    const answer = { slot: slot(index, call.json.emptyVersion, call.json.itemKey), wallet: { currency: 'token', balance: String(balance) }, instanceId: '0193a000-0000-7000-8000-0000000000a' + index, replayed: false };
    const gate = gates.shift();
    if (gate) await gate;
    return { json: answer };
  });
  // A fill unanswered for longer than the age limit is dropped: a read is then taken as it is, as after a long absence.
  const krtu = await Krtuworks.initialize(options(server, { store: memoryStore(), pendingFillMaxAgeMs: 10 }));
  await krtu.signInAsGuest({ birthDate: '2000-01-01', acceptedTerms: 'TERMS:v1 PRIVACY:v2' });
  await krtu.ready();
  await krtu.economy.inventory();
  let release!: () => void;
  gates.push(new Promise((resolve) => (release = resolve)));
  const late = krtu.economy.fillSlot(1, 'sprint');
  await new Promise((resolve) => setTimeout(resolve, 20));
  await krtu.economy.fillSlot(2, 'dash');
  // Slot 1 was emptied again meanwhile (a new version) and a newer read holds that.
  slots = [slot(1, '5'), slot(2, '0', 'dash')];
  await krtu.economy.inventory();
  server.offline.add('/v1/me/economy');
  release();
  await late;
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual((await krtu.economy.keptInventory())?.slots.map((s) => s.item), [null, 'dash']);
  await krtu.shutdown();
});

test('two fills the server commits in the other order than they were sent, answered in the order sent: the copy is read again and ends at the true balance (control: committed in the order sent ends there too; sequential fills read nothing, see above)', async () => {
  for (const reversed of [true, false]) {
    const server = new FakeServer();
    guestRoutes(server);
    let balance = 100;
    const slots = [slot(1, '0'), slot(2, '0')];
    server.on('GET', '/v1/me/economy', () => ({ json: { ...inventory(String(balance)), slots: slots.map((s) => ({ ...s })) } }));
    let commitFirst!: () => void;
    const commitGate = new Promise<void>((resolve) => (commitFirst = resolve));
    let answerSecond!: () => void;
    const answerGate = new Promise<void>((resolve) => (answerSecond = resolve));
    server.onPrefix('POST', '/v1/me/economy/slots/', async (call) => {
      const index = Number(call.path.split('/')[5]);
      // Slot 1 is the request sent first; when reversed the server commits it after slot 2's.
      if (index === 1 && reversed) await commitGate;
      balance -= 20;
      const answer = { slot: slot(index, call.json.emptyVersion, call.json.itemKey), wallet: { currency: 'token', balance: String(balance) }, instanceId: '0193a000-0000-7000-8000-0000000000a' + index, replayed: false };
      slots[index - 1] = answer.slot;
      if (index === 2 && reversed) await answerGate;
      return { json: answer };
    });
    const krtu = await Krtuworks.initialize(options(server, { store: memoryStore() }));
    await krtu.signInAsGuest({ birthDate: '2000-01-01', acceptedTerms: 'TERMS:v1 PRIVACY:v2' });
    await krtu.ready();
    await krtu.economy.inventory();
    const first = krtu.economy.fillSlot(1, 'sprint');
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = krtu.economy.fillSlot(2, 'dash');
    await new Promise((resolve) => setTimeout(resolve, 20));
    if (reversed) {
      commitFirst();
      await first;
      answerSecond();
    }
    await Promise.all([first, second]);
    await new Promise((resolve) => setTimeout(resolve, 40));
    const kept = await krtu.economy.keptInventory();
    assert.equal(kept?.wallets[0].balance, '60', reversed ? 'the true balance, not the older answer that came last' : 'in order');
    assert.deepEqual(kept?.slots.map((s) => s.item), ['sprint', 'dash']);
    await krtu.shutdown();
  }
});

test('two SDK instances sharing one store: A (slot 1) and B (slot 2) are committed B then A and answered A then B: the final 60 wins (control: one instance alone reads nothing); a failed read leaves the first told copy stale', async () => {
  for (const shared of [true, false]) {
    for (const readFails of [false, true]) {
      const server = new FakeServer();
      guestRoutes(server);
      let balance = 100;
      let gets = 0;
      const slots = [slot(1, '0'), slot(2, '0')];
      server.on('GET', '/v1/me/economy', () => {
        gets += 1;
        if (readFails && gets > 1) return { status: 503, json: { error: 'unavailable' } };
        return { json: { ...inventory(String(balance)), slots: slots.map((s) => ({ ...s })) } };
      });
      let commitFirst!: () => void;
      const commitGate = new Promise<void>((resolve) => (commitFirst = resolve));
      let answerSecond!: () => void;
      const answerGate = new Promise<void>((resolve) => (answerSecond = resolve));
      server.onPrefix('POST', '/v1/me/economy/slots/', oncePerRequest(async (call) => {
        const index = Number(call.path.split('/')[5]);
        if (index === 1) await commitGate;
        balance -= 20;
        const answer = { slot: slot(index, call.json.emptyVersion, call.json.itemKey), wallet: { currency: 'token', balance: String(balance) }, instanceId: '0193a000-0000-7000-8000-0000000000a' + index, replayed: false };
        slots[index - 1] = answer.slot;
        if (index === 2) await answerGate;
        return { json: answer };
      }));
      const store = memoryStore();
      const a = await Krtuworks.initialize(options(server, { store }));
      await a.signInAsGuest({ birthDate: '2000-01-01', acceptedTerms: 'TERMS:v1 PRIVACY:v2' });
      await a.ready();
      const b = shared ? await Krtuworks.initialize(options(server, { store })) : a;
      await b.ready();
      await a.economy.inventory();
      const told: boolean[] = [];
      a.economy.onChanged((inv) => told.push(inv.stale));
      const first = a.economy.fillSlot(1, 'sprint');
      await new Promise((resolve) => setTimeout(resolve, 20));
      const second = b.economy.fillSlot(2, 'dash');
      await new Promise((resolve) => setTimeout(resolve, 20));
      commitFirst();
      await first;
      answerSecond();
      await Promise.all([first, second]);
      await new Promise((resolve) => setTimeout(resolve, 60));
      const kept = await a.economy.keptInventory();
      if (readFails) {
        assert.equal(told[0], true, 'the answer whose balance may be the older one is not told as fresh');
        assert.equal(gets > 1, true, 'a new read was tried');
      } else {
        assert.equal(kept?.wallets[0].balance, '60', 'the true balance, not the older answer that came last');
        assert.equal(gets > 1, true, 'the copy was read again');
      }
      await a.shutdown();
      if (shared) await b.shutdown();
    }
  }
});

/** Two SDK instances sharing one store: A fills slot 1 while B reads. The server answers B's read from before A's fill is committed. */
async function lateReadAfterFill(dropFlights: boolean) {
  const server = new FakeServer();
  guestRoutes(server);
  let balance = 100;
  let slots = [slot(1, '0'), slot(2, '0')];
  let gets = 0;
  let releaseRead!: () => void;
  const readGate = new Promise<void>((resolve) => (releaseRead = resolve));
  let commitFill!: () => void;
  const commitGate = new Promise<void>((resolve) => (commitFill = resolve));
  server.on('GET', '/v1/me/economy', async () => {
    gets += 1;
    if (gets === 1) return { json: { ...inventory(String(balance)), slots } };
    if (gets === 2) {
      const before = { ...inventory(String(balance)), slots };
      await readGate;
      return { json: before };
    }
    return { status: 503, json: { error: 'unavailable' } };
  });
  server.onPrefix('POST', '/v1/me/economy/slots/', oncePerRequest(async (call) => {
    await commitGate;
    balance -= 20;
    const filled = slot(1, call.json.emptyVersion, call.json.itemKey);
    slots = [filled, slots[1]];
    return { json: { slot: filled, wallet: { currency: 'token', balance: String(balance) }, instanceId: '0193a000-0000-7000-8000-0000000000a1', replayed: false } };
  }));
  const store = memoryStore();
  const a = await Krtuworks.initialize(options(server, { store }));
  await a.signInAsGuest({ birthDate: '2000-01-01', acceptedTerms: 'TERMS:v1 PRIVACY:v2' });
  await a.ready();
  const b = await Krtuworks.initialize(options(server, { store }));
  await b.ready();
  await a.economy.inventory();
  const fill = a.economy.fillSlot(1, 'sprint');
  await new Promise((resolve) => setTimeout(resolve, 20));
  const read = b.economy.inventory();
  await new Promise((resolve) => setTimeout(resolve, 20));
  // Another process without Web Locks overwrote the shared list of requests in flight.
  if (dropFlights) for (const key of await store.keys('krtu:')) if (key.endsWith(':flights')) await store.delete(key);
  commitFill();
  await fill;
  await new Promise((resolve) => setTimeout(resolve, 40));
  releaseRead();
  const late = await read;
  await new Promise((resolve) => setTimeout(resolve, 40));
  const kept = await a.economy.keptInventory();
  await a.shutdown();
  await b.shutdown();
  return { kept, late };
}

test('a read that started before a successful fill and answered after it replaces nothing and leaves the resync pending (the fill with a failed resync read: 80, slot filled, stale)', async () => {
  const { kept, late } = await lateReadAfterFill(false);
  assert.equal(kept?.wallets[0].balance, '80', 'the fill\'s balance, not the older read\'s 100');
  assert.equal(kept?.slots[0].item, 'sprint', 'the filled slot stays filled');
  assert.equal(kept?.stale, true);
  assert.equal(late.wallets[0].balance, '80', 'the late read hands back the kept copy');
  assert.equal(late.stale, true, 'and tells it may be out of date: the resync is still pending');
});

test('control: a read that started after the fill finished is taken and clears the resync', async () => {
  const server = new FakeServer();
  guestRoutes(server);
  let balance = 100;
  let slots = [slot(1, '0'), slot(2, '0')];
  server.on('GET', '/v1/me/economy', () => ({ json: { ...inventory(String(balance)), slots } }));
  server.onPrefix('POST', '/v1/me/economy/slots/', (call) => {
    balance -= 20;
    const filled = slot(1, call.json.emptyVersion, call.json.itemKey);
    slots = [filled, slots[1]];
    return { json: { slot: filled, wallet: { currency: 'token', balance: String(balance) }, instanceId: '0193a000-0000-7000-8000-0000000000a1', replayed: false } };
  });
  const store = memoryStore();
  const a = await Krtuworks.initialize(options(server, { store }));
  await a.signInAsGuest({ birthDate: '2000-01-01', acceptedTerms: 'TERMS:v1 PRIVACY:v2' });
  await a.ready();
  await a.economy.inventory();
  await a.economy.fillSlot(1, 'sprint');
  await new Promise((resolve) => setTimeout(resolve, 40));
  const after = await a.economy.inventory();
  assert.equal(after.stale, false);
  assert.equal(after.wallets[0].balance, '80');
  assert.equal((await a.economy.keptInventory())?.slots[0].item, 'sprint');
  await a.shutdown();
});

test('without Web Locks (one process only): a shared list that lost this read\'s entry is not trusted, the late read is set aside like one that overlapped a fill; control: the intact list does the same only because the fill finished', async () => {
  const nav = globalThis.navigator as { locks?: unknown };
  Object.defineProperty(nav, 'locks', { value: undefined, configurable: true });
  try {
    const lost = await lateReadAfterFill(true);
    assert.equal(lost.kept?.wallets[0].balance, '80');
    assert.equal(lost.kept?.stale, true);
    assert.equal(lost.late.stale, true);
    const intact = await lateReadAfterFill(false);
    assert.equal(intact.kept?.wallets[0].balance, '80');
    assert.equal(intact.late.stale, true);
  } finally {
    delete (nav as { locks?: unknown }).locks;
  }
});

test('without Web Locks: a read whose entry in the shared list was lost while no fill happened is set aside (copy kept, marked stale), not trusted as newer', async () => {
  const nav = globalThis.navigator as { locks?: unknown };
  Object.defineProperty(nav, 'locks', { value: undefined, configurable: true });
  try {
    const server = new FakeServer();
    guestRoutes(server);
    let gets = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    server.on('GET', '/v1/me/economy', async () => {
      gets += 1;
      if (gets === 1) return { json: inventory('100') };
      await gate;
      return { json: inventory('70') };
    });
    const store = memoryStore();
    const a = await Krtuworks.initialize(options(server, { store }));
    await a.signInAsGuest({ birthDate: '2000-01-01', acceptedTerms: 'TERMS:v1 PRIVACY:v2' });
    await a.ready();
    await a.economy.inventory();
    const read = a.economy.inventory();
    await new Promise((resolve) => setTimeout(resolve, 20));
    for (const key of await store.keys('krtu:')) if (key.endsWith(':flights')) await store.delete(key);
    release();
    const answered = await read;
    assert.equal(answered.stale, true);
    assert.equal(answered.wallets[0].balance, '100', 'the kept copy, not the unverified answer');
    const next = await a.economy.inventory();
    assert.equal(next.stale, false, 'control: a read with its entry intact is taken');
    assert.equal(next.wallets[0].balance, '70');
    await a.shutdown();
  } finally {
    delete (nav as { locks?: unknown }).locks;
  }
});

/** A lock manager that runs requests of one name one at a time; a request waits first for the promise `hold` returns for it (none: it goes on at once). */
function holdingLocks(hold: (name: string) => Promise<void> | null) {
  const tails = new Map<string, Promise<unknown>>();
  return {
    async request(name: string, fn: () => Promise<unknown>) {
      await hold(name);
      const run = (tails.get(name) ?? Promise.resolve()).then(fn);
      tails.set(name, run.catch(() => undefined));
      return run;
    },
  };
}

test('a fill that finishes between a read leaving the flight list and the read being kept does not let the older read win: the copy keeps the slot filled (control: the same without the pause)', async () => {
  for (const pause of [true, false]) {
    const server = new FakeServer();
    guestRoutes(server);
    let balance = 100;
    let slots = [slot(1, '0'), slot(2, '0')];
    let gets = 0;
    let answered = false;
    let commitFill!: () => void;
    const commitGate = new Promise<void>((resolve) => (commitFill = resolve));
    server.on('GET', '/v1/me/economy', () => {
      gets += 1;
      // The reads that follow the fill to resync the copy fail: only the answers of the two early reads are in play.
      if (gets > 2) return { status: 503, json: { error: { code: 'unavailable', message: 'x' } } };
      const view = { json: { ...inventory(String(balance)), slots } };
      if (gets === 2) answered = true;
      return view;
    });
    server.onPrefix('POST', '/v1/me/economy/slots/', async (call) => {
      await commitGate;
      balance -= 20;
      const filled = slot(1, call.json.emptyVersion, call.json.itemKey);
      slots = [filled, slots[1]];
      return { json: { slot: filled, wallet: { currency: 'token', balance: String(balance) }, instanceId: '0193a000-0000-7000-8000-0000000000a1', replayed: false } };
    });
    const flow = new AsyncLocalStorage<boolean>();
    let afterAnswer = 0;
    let releaseKeep!: () => void;
    const keepGate = new Promise<void>((resolve) => (releaseKeep = resolve));
    const nav = globalThis.navigator as { locks?: unknown };
    // The read's second lock request after its answer is where a split decision and cache write would be: it waits for the fill.
    Object.defineProperty(nav, 'locks', {
      value: holdingLocks(() => (pause && flow.getStore() && answered && ++afterAnswer === 2 ? keepGate : null)),
      configurable: true,
    });
    try {
      const store = memoryStore();
      const a = await Krtuworks.initialize(options(server, { store }));
      await a.signInAsGuest({ birthDate: '2000-01-01', acceptedTerms: 'TERMS:v1 PRIVACY:v2' });
      await a.ready();
      await a.economy.inventory();
      const fill = a.economy.fillSlot(1, 'sprint');
      await new Promise((resolve) => setTimeout(resolve, 20));
      const read = flow.run(true, () => a.economy.inventory());
      await new Promise((resolve) => setTimeout(resolve, 40));
      commitFill();
      await fill;
      releaseKeep();
      await read;
      await new Promise((resolve) => setTimeout(resolve, 60));
      const kept = await a.economy.keptInventory();
      assert.equal(kept?.slots[0].item, 'sprint', 'the older read\'s view (slot empty) did not replace the fill\'s answer');
      await a.shutdown();
    } finally {
      delete (nav as { locks?: unknown }).locks;
    }
  }
});

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A server whose fill answer is lost. `lose(n)` decides what the n-th send of the fill does: 'drop' loses the answer (the client
 * sees a cut connection) after committing at once, 'drop-late' loses it and commits 100 ms later (the server was slow), 'drop-never'
 * loses it without ever committing (the request never arrived); a later send answers the stored result of the commit
 * (replayed) or commits now. A response object is answered as it is.
 */
async function lostFill(lose: (n: number) => 'drop' | 'drop-late' | 'drop-never' | 'send' | { status: number; json: unknown }, extra: Partial<Parameters<typeof options>[1]> = {}) {
  const server = new FakeServer();
  guestRoutes(server);
  let balance = 100;
  let slots = [slot(1, '0'), slot(2, '0')];
  let commits = 0;
  let stored: Record<string, unknown> | null = null;
  const commit = (body: any) => {
    commits += 1;
    balance -= 20;
    const filled = slot(1, body.emptyVersion, body.itemKey);
    slots = [filled, slots[1]];
    stored = { slot: filled, wallet: { currency: 'token', balance: String(balance) }, instanceId: '0193a000-0000-7000-8000-0000000000a1' };
  };
  let sends = 0;
  server.on('GET', '/v1/me/economy', () => ({ json: { ...inventory(String(balance)), slots } }));
  server.onPrefix('POST', '/v1/me/economy/slots/', (call) => {
    sends += 1;
    const what = lose(sends);
    if (typeof what === 'object') return what;
    if (what === 'drop-late') setTimeout(() => commit(call.json), 100);
    if (what === 'drop-never') throw new TypeError('connection dropped');
    if (what === 'drop-late') throw new TypeError('connection dropped');
    if (stored) return { json: { ...stored, replayed: true } };
    commit(call.json);
    if (what === 'drop') throw new TypeError('connection dropped');
    return { json: { ...stored, replayed: false } };
  });
  const store = memoryStore();
  const a = await Krtuworks.initialize(options(server, { store, ...extra }));
  await a.signInAsGuest({ birthDate: '2000-01-01', acceptedTerms: 'TERMS:v1 PRIVACY:v2' });
  await a.ready();
  await a.economy.inventory();
  const posts = () => server.calls.filter((c) => c.method === 'POST' && c.path === '/v1/me/economy/slots/1/fill');
  return { server, a, store, posts, commits: () => commits };
}

test('a fill whose answer was lost is sent again unchanged: a read that finds the slot empty before the late commit is not taken as fresh, and the stored result ends it (provider 100/EMPTY read, then 80/FILLED)', async () => {
  const { a, posts, commits } = await lostFill((n) => (n === 1 ? 'drop-late' : 'send'));
  const fill = a.economy.fillSlot(1, 'sprint');
  await wait(30);
  const early = await a.economy.inventory();
  assert.equal(early.wallets[0].balance, '100', 'read before the late commit');
  assert.equal(early.stale, true, 'not fresh: the fill has no known end');
  await wait(100);
  assert.equal(commits(), 1, 'the server committed late');
  const after = await a.economy.inventory();
  assert.equal(after.stale, true, 'a read after the commit is still not taken until the replay has answered');
  const result = await fill;
  assert.equal(result.replayed, true, 'the stored result of the first send');
  assert.equal(result.slot.item, 'sprint');
  assert.equal(commits(), 1, 'charged once');
  const [first, again] = posts();
  assert.equal(posts().length, 2);
  assert.deepEqual(again.json, first.json, 'same requestId, same emptyVersion, same item');
  await wait(60);
  const fresh = await a.economy.inventory();
  assert.equal(fresh.stale, false, 'fresh once the terminal result is known');
  assert.equal(fresh.wallets[0].balance, '80');
  assert.equal(fresh.slots[0].item, 'sprint');
  await a.shutdown();
});

test('control: a fill that never reached the server is performed once by the repeat (replayed false)', async () => {
  const { a, posts, commits } = await lostFill((n) => (n === 1 ? 'drop-never' : 'send'));
  const result = await a.economy.fillSlot(1, 'sprint');
  assert.equal(result.replayed, false);
  assert.equal(result.slot.item, 'sprint');
  assert.equal(commits(), 1);
  assert.equal(posts().length, 2);
  assert.equal(posts()[1].json.requestId, posts()[0].json.requestId);
  await wait(60);
  const fresh = await a.economy.inventory();
  assert.equal(fresh.stale, false);
  assert.equal(fresh.wallets[0].balance, '80');
  await a.shutdown();
});

test('control: a definite refusal (4xx) is terminal: no repeat, nothing pending, a read in flight is taken as it is', async () => {
  const { a, posts, store } = await lostFill(() => ({ status: 422, json: { error: { code: 'insufficient_funds', message: 'x' } } }));
  await assert.rejects(a.economy.fillSlot(1, 'sprint'), (err: KrtuworksError) => err.code === 'insufficient_funds');
  assert.equal(posts().length, 1);
  assert.equal((await store.keys('krtu:')).some((k) => k.endsWith(':pending')), false);
  assert.equal((await a.economy.inventory()).stale, false);
  await a.shutdown();
});

test('a repeat the server refuses with a 4xx ends the fill: the error reaches the game, nothing stays pending, the copy is read again', async () => {
  const { a, posts, store, server } = await lostFill((n) => (n === 1 ? 'drop-never' : { status: 422, json: { error: { code: 'insufficient_funds', message: 'x' } } }));
  const reads = server.count('GET', '/v1/me/economy');
  await assert.rejects(a.economy.fillSlot(1, 'sprint'), (err: KrtuworksError) => err.code === 'insufficient_funds');
  assert.equal(posts().length, 2);
  assert.equal((await store.keys('krtu:')).some((k) => k.endsWith(':pending')), false);
  await wait(60);
  assert.equal(server.count('GET', '/v1/me/economy') > reads, true, 'the inventory was read after the end');
  assert.equal((await a.economy.inventory()).stale, false);
  await a.shutdown();
});

test('a second fill of the slot while the first is pending joins it (one requestId); a fill of another item waits for it and is then sent on its own', async () => {
  const { a, posts, commits } = await lostFill((n) => (n === 1 ? 'drop-late' : 'send'));
  const one = a.economy.fillSlot(1, 'sprint');
  await wait(30);
  const two = a.economy.fillSlot(1, 'sprint');
  const other = a.economy.fillSlot(1, 'dash');
  other.catch(() => undefined);
  const [x, y] = await Promise.all([one, two]);
  assert.deepEqual(x, y);
  assert.equal(commits(), 1);
  assert.equal(new Set(posts().slice(0, 2).map((c) => c.json.requestId)).size, 1);
  await other;
  assert.equal(posts().some((c) => c.json.itemKey === 'dash'), true, 'control: the other item went out as its own request');
  assert.notEqual(posts().find((c) => c.json.itemKey === 'dash')!.json.requestId, posts()[0].json.requestId);
  await a.shutdown();
});

test('signing out drops the pending fill: it is not sent again for the next player', async () => {
  const { a, posts, store } = await lostFill((n) => (n === 1 ? 'drop-never' : 'send'));
  const fill = a.economy.fillSlot(1, 'sprint');
  fill.catch(() => undefined);
  await wait(30);
  await a.signOut();
  await assert.rejects(fill, (err: KrtuworksError) => err.code === 'signed_out');
  assert.equal(posts().length, 1);
  assert.equal((await store.keys('krtu:')).some((k) => k.endsWith(':pending')), false);
  await a.shutdown();
});

test('when the repeats run out the fill stays pending: the error reaches the game, reads stay stale, and the next read sends it again', async () => {
  let down = true;
  const { a, posts, store } = await lostFill(() => (down ? 'drop-never' : 'send'));
  await assert.rejects(a.economy.fillSlot(1, 'sprint'), (err: KrtuworksError) => err.code === 'network_error');
  assert.equal(posts().length, 6);
  assert.equal(new Set(posts().map((c) => c.json.requestId)).size, 1);
  assert.equal((await store.keys('krtu:')).some((k) => k.endsWith(':pending')), true);
  assert.equal((await a.economy.keptInventory())?.stale, true);
  down = false;
  assert.equal((await a.economy.inventory()).stale, true, 'a read while the fill has no known end is not fresh');
  await wait(100);
  assert.equal(posts().length, 7, 'the read sent it again');
  assert.equal(posts()[6].json.requestId, posts()[0].json.requestId);
  await wait(60);
  assert.equal((await a.economy.inventory()).stale, false);
  await a.shutdown();
});

/**
 * Two SDK instances over one store, the first with a fill whose POST has reached the server and hangs (a process that is killed
 * before any answer looks the same to the second one). The server commits once per request id.
 */
async function hungFill(options2: { second?: Partial<Parameters<typeof options>[1]> } = {}) {
  const server = new FakeServer();
  guestRoutes(server);
  let balance = 100;
  let slots = [slot(1, '0'), slot(2, '0')];
  let commits = 0;
  let release!: () => void;
  const hold = new Promise<void>((resolve) => (release = resolve));
  const store = memoryStore();
  const seenInStore: Array<string[]> = [];
  server.on('GET', '/v1/me/economy', () => ({ json: { ...inventory(String(balance)), slots } }));
  server.onPrefix('POST', '/v1/me/economy/slots/', oncePerRequest(async (call) => {
    seenInStore.push((await store.keys('krtu:')).filter((k) => k.endsWith(':pending')));
    commits += 1;
    balance -= 20;
    const filled = slot(1, call.json.emptyVersion, call.json.itemKey);
    slots = [filled, slots[1]];
    // The commit happened; the answer waits for the first send only.
    if (commits === 1) await hold;
    return { json: { slot: filled, wallet: { currency: 'token', balance: String(balance) }, instanceId: '0193a000-0000-7000-8000-0000000000a1', replayed: false } };
  }));
  const a = await Krtuworks.initialize(options(server, { store }));
  await a.signInAsGuest({ birthDate: '2000-01-01', acceptedTerms: 'TERMS:v1 PRIVACY:v2' });
  await a.ready();
  const b = await Krtuworks.initialize(options(server, { store, ...options2.second }));
  await b.ready();
  await a.economy.inventory();
  const posts = () => server.calls.filter((c) => c.method === 'POST' && c.path === '/v1/me/economy/slots/1/fill');
  return { server, a, b, store, posts, release, commits: () => commits, seenInStore, setBalance: (n: number) => (balance = n) };
}

test('a fill is written to the shared store before its first POST (the record a killed process leaves), and removed on the terminal answer', async () => {
  const { a, b, store, release, seenInStore } = await hungFill();
  const fill = a.economy.fillSlot(1, 'sprint');
  fill.catch(() => undefined);
  await wait(40);
  assert.equal(seenInStore[0]?.length, 1, 'the record was in the store when the POST arrived');
  const [key] = seenInStore[0];
  const record = (await store.get<any[]>(key))![0];
  assert.deepEqual(Object.keys(record).sort(), ['createdAt', 'emptyVersion', 'index', 'itemKey', 'requestId']);
  assert.equal(record.index, 1);
  assert.equal(record.itemKey, 'sprint');
  assert.equal(record.emptyVersion, '0');
  assert.equal(typeof record.requestId, 'string');
  assert.equal(Math.abs(Date.now() - record.createdAt) < 5000, true);
  release();
  await fill;
  assert.equal(await store.get(key), undefined, 'removed on the terminal answer');
  await a.shutdown();
  await b.shutdown();
});

test('first instance POST reached the provider and hangs: the second instance sharing the store does not read fresh and sends the same request id; charged once', async () => {
  const { a, b, posts, release, commits } = await hungFill();
  const fill = a.economy.fillSlot(1, 'sprint');
  fill.catch(() => undefined);
  await wait(40);
  assert.equal(posts().length, 1);
  const first = await b.economy.inventory();
  assert.equal(first.stale, true, 'not fresh: the fill has no known end');
  await wait(60);
  assert.equal(posts().length, 2, 'the second instance completed it with the same request');
  assert.equal(posts()[1].json.requestId, posts()[0].json.requestId);
  assert.deepEqual(posts()[1].json, posts()[0].json);
  assert.equal(commits(), 1, 'charged once');
  release();
  await fill;
  await wait(80);
  const fresh = await b.economy.inventory();
  assert.equal(fresh.stale, false);
  assert.equal(fresh.wallets[0].balance, '80');
  assert.equal(fresh.slots[0].pendingFill, false);
  await a.shutdown();
  await b.shutdown();
});

test('while a fill is pending its slot says so (pendingFill) in the inventory and the kept copy, and no other slot does; it clears with the terminal answer', async () => {
  const { a, b, release } = await hungFill();
  const told: boolean[][] = [];
  a.economy.onChanged((inv) => told.push(inv.slots.map((s) => s.pendingFill)));
  assert.deepEqual((await a.economy.keptInventory())?.slots.map((s) => s.pendingFill), [false, false], 'control: nothing pending before the fill');
  const fill = a.economy.fillSlot(1, 'sprint');
  fill.catch(() => undefined);
  await wait(40);
  assert.deepEqual((await a.economy.keptInventory())?.slots.map((s) => s.pendingFill), [true, false]);
  assert.deepEqual((await b.economy.inventory()).slots.map((s) => s.pendingFill), [true, false]);
  release();
  await fill;
  await wait(80);
  assert.deepEqual((await a.economy.keptInventory())?.slots.map((s) => s.pendingFill), [false, false]);
  assert.deepEqual((await a.economy.inventory()).slots.map((s) => s.pendingFill), [false, false]);
  assert.equal(told.length > 0 && told.every((t) => !t[0]), true, 'a listener is never told a finished fill as pending');
  await a.shutdown();
  await b.shutdown();
});

test('a record older than 10 minutes is dropped, not sent: no replay, the inventory is read and fresh (control: one of 9 minutes is replayed)', async () => {
  for (const ageMin of [11, 9]) {
    const { a, b, store, posts, release, commits } = await hungFill();
    const fill = a.economy.fillSlot(1, 'sprint');
    fill.catch(() => undefined);
    await wait(40);
    const key = (await store.keys('krtu:')).find((k) => k.endsWith(':pending'))!;
    const records = (await store.get<any[]>(key))!;
    await store.set(key, records.map((r) => ({ ...r, createdAt: Date.now() - ageMin * 60_000 })));
    const read = await b.economy.inventory();
    await wait(60);
    if (ageMin > 10) {
      assert.equal(posts().length, 1, 'not sent again');
      assert.equal(read.stale, false, 'the read is the server truth');
      assert.equal(read.slots[0].pendingFill, false);
      assert.equal((await store.keys('krtu:')).some((k) => k.endsWith(':pending')), false, 'the record is gone');
    } else {
      assert.equal(posts().length, 2, 'control: a younger record is sent again');
      assert.equal(read.stale, true);
    }
    assert.equal(commits(), 1);
    release();
    await fill.catch(() => undefined);
    await a.shutdown();
    await b.shutdown();
  }
});

test('the age limit is an option: a record older than it is dropped (control: the default keeps a minute-old one)', async () => {
  for (const limit of [30, undefined]) {
    const { a, b, posts, release } = await hungFill({ second: { pendingFillMaxAgeMs: limit } });
    const fill = a.economy.fillSlot(1, 'sprint');
    fill.catch(() => undefined);
    await wait(80);
    const read = await b.economy.inventory();
    await wait(60);
    assert.equal(posts().length, limit ? 1 : 2);
    assert.equal(read.stale, !limit);
    release();
    await fill.catch(() => undefined);
    await a.shutdown();
    await b.shutdown();
  }
});

test('control: a refusal (4xx) of the first send removes the record too, and the pending mark with it', async () => {
  const { a, store, server } = await lostFill(() => ({ status: 422, json: { error: { code: 'insufficient_funds', message: 'x' } } }));
  await assert.rejects(a.economy.fillSlot(1, 'sprint'), (err: KrtuworksError) => err.code === 'insufficient_funds');
  assert.equal((await store.keys('krtu:')).some((k) => k.endsWith(':pending')), false);
  assert.deepEqual((await a.economy.keptInventory())?.slots.map((s) => s.pendingFill), [false, false]);
  assert.equal(server.count('POST', '/v1/me/economy/slots/1/fill'), 1);
  await a.shutdown();
});

test('the age limit is checked before every send of the repeat loop: a first send that failed is not repeated once the record is too old (control: within the limit it is repeated and ends)', async () => {
  for (const limit of [100, 60_000]) {
    const { a, store, posts } = await lostFill((n) => (n === 1 ? 'drop-never' : 'send'), { pendingFillMaxAgeMs: limit });
    const fill = a.economy.fillSlot(1, 'sprint');
    if (limit === 100) {
      await assert.rejects(fill, (err: KrtuworksError) => err.code === 'fill_expired');
      await wait(400);
      assert.equal(posts().length, 1, 'no send after the limit');
      assert.equal((await store.keys('krtu:')).some((k) => k.endsWith(':pending')), false, 'the record is gone');
      assert.equal((await a.economy.keptInventory())?.slots[0].pendingFill, false);
    } else {
      assert.equal((await fill).slot.item, 'sprint');
      assert.equal(posts().length, 2, 'control: repeated within the limit');
    }
    await a.shutdown();
  }
});

test('an expired fill reads the inventory once without a new send: the listener gets the server truth, the error stays fill_expired (control: a failed read keeps the copy stale, still no second send)', async () => {
  for (const readFails of [false, true]) {
    const { server, a, posts } = await lostFill((n) => (n === 1 ? 'drop' : 'send'), { pendingFillMaxAgeMs: 100 });
    const told: Array<{ balance: string; stale: boolean }> = [];
    a.economy.onChanged((inv) => told.push({ balance: inv.wallets[0].balance, stale: inv.stale }));
    if (readFails) server.on('GET', '/v1/me/economy', () => ({ status: 500, json: { error: { code: 'internal', message: 'x' } } }));
    const reads = server.count('GET', '/v1/me/economy');
    await assert.rejects(a.economy.fillSlot(1, 'sprint'), (err: KrtuworksError) => err.code === 'fill_expired');
    await wait(400);
    assert.equal(posts().length, 1, 'no second send');
    assert.equal(server.count('GET', '/v1/me/economy') - reads, 1, 'one independent read');
    const kept = await a.economy.keptInventory();
    if (readFails) {
      assert.equal(kept?.stale, true);
      assert.equal(kept?.wallets[0].balance, '100');
      assert.equal(told.at(-1)?.stale, true);
    } else {
      assert.deepEqual(told.at(-1), { balance: '80', stale: false });
      assert.equal(kept?.wallets[0].balance, '80');
      assert.equal(kept?.slots[0].item, 'sprint');
    }
    await a.shutdown();
  }
});

test('a record made in the future (the device clock was set back) is expired: no replay, the inventory is read (control: a record of now is replayed)', async () => {
  for (const offsetMs of [60_000, 0]) {
    const { a, b, store, posts, release } = await hungFill();
    const fill = a.economy.fillSlot(1, 'sprint');
    fill.catch(() => undefined);
    await wait(40);
    const key = (await store.keys('krtu:')).find((k) => k.endsWith(':pending'))!;
    await store.set(key, (await store.get<any[]>(key))!.map((r) => ({ ...r, createdAt: Date.now() + offsetMs })));
    const read = await b.economy.inventory();
    await wait(60);
    if (offsetMs > 0) {
      assert.equal(posts().length, 1, 'not sent again');
      assert.equal(read.stale, false);
      assert.equal((await store.keys('krtu:')).some((k) => k.endsWith(':pending')), false);
    } else {
      assert.equal(posts().length, 2, 'control: replayed');
      assert.equal(read.stale, true);
    }
    release();
    await fill.catch(() => undefined);
    await a.shutdown();
    await b.shutdown();
  }
});

async function sharedSlots() {
  const server = new FakeServer();
  guestRoutes(server);
  const store = memoryStore();
  let release!: () => void;
  const hold = new Promise<void>((resolve) => (release = resolve));
  let balance = 100;
  const slots = [slot(1, '0'), slot(2, '0')];
  server.on('GET', '/v1/me/economy', () => ({ json: { ...inventory(String(balance)), slots: slots.map((s) => ({ ...s })) } }));
  server.onPrefix('POST', '/v1/me/economy/slots/', oncePerRequest(async (call) => {
    const index = Number(call.path.split('/')[5]);
    balance -= 20;
    const filled = slot(index, call.json.emptyVersion, call.json.itemKey);
    if (index === 1) await hold;
    return { json: { slot: filled, wallet: { currency: 'token', balance: String(balance) }, instanceId: '0193a000-0000-7000-8000-0000000000a' + index, replayed: false } };
  }));
  const a = await Krtuworks.initialize(options(server, { store }));
  await a.signInAsGuest({ birthDate: '2000-01-01', acceptedTerms: 'TERMS:v1 PRIVACY:v2' });
  await a.ready();
  const b = await Krtuworks.initialize(options(server, { store }));
  await b.ready();
  await a.economy.inventory();
  const requestIds = (index: number) => [...new Set(server.calls.filter((c) => c.method === 'POST' && c.path === `/v1/me/economy/slots/${index}/fill`).map((c) => (c.json as any).requestId as string))];
  const records = async () => {
    const key = (await store.keys('krtu:')).find((k) => k.endsWith(':pending'));
    return key ? ((await store.get<any[]>(key)) ?? []) : [];
  };
  return { a, b, release, requestIds, records };
}

test('two instances sharing a store fill the same slot from one snapshot with different items: one request id reaches the server until the first ends, and the first record is never lost (control: the same item joins; another slot is independent)', async () => {
  for (const mode of ['different', 'same', 'other-slot'] as const) {
    const { a, b, release, requestIds, records } = await sharedSlots();
    const first = a.economy.fillSlot(1, 'speed');
    const second = b.economy.fillSlot(mode === 'other-slot' ? 2 : 1, mode === 'same' ? 'speed' : 'shield');
    first.catch(() => undefined);
    second.catch(() => undefined);
    await wait(120);
    const held = await records();
    if (mode === 'other-slot') {
      assert.equal(requestIds(1).length, 1);
      assert.equal(requestIds(2).length, 1, 'control: the other slot is not blocked');
      assert.deepEqual(held.map((r) => r.index).sort(), [1]);
    } else {
      assert.equal(requestIds(1).length, 1, 'one request id for the slot while the first is not terminal');
      assert.equal(held.length, 1);
      assert.equal(held[0].itemKey, 'speed', 'the first record is kept');
      assert.equal(held[0].requestId, requestIds(1)[0]);
    }
    release();
    await first.catch(() => undefined);
    await second.catch(() => undefined);
    assert.equal(requestIds(1).length, mode === 'different' ? 2 : 1, mode === 'different' ? 'the second item goes only after the first ended' : 'joined');
    assert.deepEqual(await records(), []);
    await a.shutdown();
    await b.shutdown();
  }
});

/** A server for the item writes: one commit per request id, as the server does; `drop` loses the n-th answer after committing it. */
async function itemServer(opts: { dropFirstAnswer?: boolean; stacks?: Array<{ item: string; count: number }>; balance?: string } = {}) {
  const server = new FakeServer();
  guestRoutes(server);
  let balance = opts.balance ?? '100';
  let count = 0;
  const bought = new Map<string, Record<string, unknown>>();
  const used = new Map<string, Record<string, unknown>>();
  let dropped = !opts.dropFirstAnswer;
  server.on('GET', '/v1/me/economy', () => ({ json: { ...inventory(balance), stacks: opts.stacks ?? (count > 0 ? [{ item: 'potion', count }] : []) } }));
  server.on('POST', '/v1/me/economy/items/potion/buy', (call) => {
    const earlier = bought.get(call.json.requestId);
    let answer: Record<string, unknown>;
    if (earlier) answer = { ...earlier, replayed: true };
    else {
      const qty = call.json.qty ?? 1;
      count += qty;
      balance = String(Number(balance) - 10 * qty);
      answer = { item: 'potion', qty, wallet: { currency: 'coin', balance }, count, replayed: false };
      bought.set(call.json.requestId, answer);
    }
    if (!dropped) {
      dropped = true;
      throw new TypeError('connection dropped');
    }
    return { json: answer };
  });
  server.on('POST', '/v1/me/economy/items/potion/consume', (call) => {
    const earlier = used.get(call.json.requestId);
    if (earlier) return { json: { ...earlier, replayed: true } };
    count -= call.json.qty;
    const answer = { item: 'potion', consumed: call.json.qty, count, replayed: false };
    used.set(call.json.requestId, answer);
    return { json: answer };
  });
  server.on('POST', '/v1/me/economy/items/gem/buy', () => ({ status: 422, json: { error: { code: 'item_not_for_sale', message: 'x' } } }));
  const krtu = await Krtuworks.initialize(options(server, { store: memoryStore() }));
  await krtu.signInAsGuest({ birthDate: '2000-01-01', acceptedTerms: 'TERMS:v1 PRIVACY:v2' });
  await krtu.ready();
  return { server, krtu };
}

test('buyItem sends the item, the quantity and a request id of its own, and answers the wallet and the count (control: no qty is left out of the body)', async () => {
  const { server, krtu } = await itemServer();
  const one = await krtu.economy.buyItem('potion');
  assert.deepEqual(one, { item: 'potion', qty: 1, wallet: { currency: 'coin', balance: '90' }, count: 1, replayed: false });
  const three = await krtu.economy.buyItem('potion', 3);
  assert.equal(three.qty, 3);
  assert.equal(three.count, 4);
  const posts = server.calls.filter((c) => c.method === 'POST' && c.path === '/v1/me/economy/items/potion/buy');
  assert.equal('qty' in posts[0].json, false);
  assert.equal(posts[1].json.qty, 3);
  assert.match(posts[0].json.requestId, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.notEqual(posts[0].json.requestId, posts[1].json.requestId, 'every call has a request id of its own');
  assert.deepEqual(Object.keys(posts[0].json).sort(), ['requestId']);
  await krtu.shutdown();
});

test('buyItem whose answer was lost is sent again with the same request id and charged once (control: a clean call is one send)', async () => {
  const lost = await itemServer({ dropFirstAnswer: true });
  const result = await lost.krtu.economy.buyItem('potion', 2);
  const posts = lost.server.calls.filter((c) => c.path === '/v1/me/economy/items/potion/buy');
  assert.equal(posts.length, 2);
  assert.equal(posts[0].json.requestId, posts[1].json.requestId);
  assert.equal(result.replayed, true);
  assert.equal(result.wallet?.balance, '80', 'charged once for two potions');
  assert.equal(result.count, 2);
  await lost.krtu.shutdown();
  const clean = await itemServer();
  await clean.krtu.economy.buyItem('potion');
  assert.equal(clean.server.calls.filter((c) => c.path === '/v1/me/economy/items/potion/buy').length, 1);
  await clean.krtu.shutdown();
});

test('a refused buy is final: no second send, the server code reaches the game', async () => {
  const { server, krtu } = await itemServer();
  await assert.rejects(krtu.economy.buyItem('gem'), (err: KrtuworksError) => err.code === 'item_not_for_sale' && err.status === 422);
  assert.equal(server.calls.filter((c) => c.path === '/v1/me/economy/items/gem/buy').length, 1);
  await krtu.shutdown();
});

test('consume sends the quantity and a request id, answers the count left, and each call has a request id of its own', async () => {
  const { server, krtu } = await itemServer();
  await krtu.economy.buyItem('potion', 5);
  const used = await krtu.economy.consume('potion', 2);
  assert.deepEqual(used, { item: 'potion', consumed: 2, count: 3, replayed: false });
  const post = server.calls.filter((c) => c.path === '/v1/me/economy/items/potion/consume')[0];
  assert.deepEqual(Object.keys(post.json).sort(), ['qty', 'requestId']);
  assert.equal(post.json.qty, 2);
  const again = await krtu.economy.consume('potion', 1);
  assert.equal(again.count, 2, 'a new call is a new request id');
  await krtu.shutdown();
});

test('a quantity that is not a whole number of 1 or more is refused on the device, nothing is sent (control: 1 is sent)', async () => {
  const { server, krtu } = await itemServer();
  await assert.rejects(krtu.economy.buyItem('potion', 0), TypeError);
  await assert.rejects(krtu.economy.buyItem('potion', 1.5), TypeError);
  await assert.rejects(krtu.economy.consume('potion', 0), TypeError);
  await assert.rejects(krtu.economy.consume('potion', -2), TypeError);
  assert.equal(server.calls.filter((c) => c.path.startsWith('/v1/me/economy/items/')).length, 0);
  await krtu.economy.consume('potion', 1);
  assert.equal(server.calls.filter((c) => c.path.startsWith('/v1/me/economy/items/')).length, 1);
  await krtu.shutdown();
});

test('the inventory parses stacks, and a negative balance stays the text the server sent (control: a positive one too)', async () => {
  const { krtu } = await itemServer({ stacks: [{ item: 'potion', count: 3 }, { item: 'key', count: 1 }], balance: '-12.50' });
  const seen = await krtu.economy.inventory();
  assert.deepEqual(seen.stacks, [{ item: 'potion', count: 3 }, { item: 'key', count: 1 }]);
  assert.equal(seen.wallets[0].balance, '-12.50');
  assert.equal((await krtu.economy.keptInventory())?.wallets[0].balance, '-12.50');
  await krtu.shutdown();
  const owing = await itemServer({ balance: '-0.000000000000000001' });
  assert.equal((await owing.krtu.economy.inventory()).wallets[0].balance, '-0.000000000000000001');
  await owing.krtu.shutdown();
});

test('a buy that overdraws is answered with the negative balance as text (the server allows a debt after a refund)', async () => {
  const { krtu } = await itemServer({ balance: '5' });
  const result = await krtu.economy.buyItem('potion');
  assert.equal(result.wallet?.balance, '-5');
  await krtu.shutdown();
});

test('after a buy the kept inventory is read again: the listener hears the new balance and stacks (control: no copy kept, no read)', async () => {
  const { server, krtu } = await itemServer();
  const heard: Array<{ balance: string; stacks: number }> = [];
  krtu.economy.onChanged((inv) => heard.push({ balance: inv.wallets[0].balance, stacks: inv.stacks.length }));
  const reads = () => server.calls.filter((c) => c.method === 'GET' && c.path === '/v1/me/economy').length;
  await krtu.economy.buyItem('potion');
  assert.equal(reads(), 0, 'without a kept copy there is nothing to refresh');
  await krtu.economy.inventory();
  assert.equal(reads(), 1);
  await krtu.economy.buyItem('potion');
  assert.equal(reads(), 2);
  assert.deepEqual(heard[heard.length - 1], { balance: '80', stacks: 1 });
  await krtu.shutdown();
});

/** An app with two slot groups: `default` (slot 1 filled in the answer's slots) and `emotes`, each with a slot 1. */
async function groupsServer() {
  const server = new FakeServer();
  guestRoutes(server);
  const emote = (index: number, emptyVersion: string) => ({ ...slot(index, emptyVersion) });
  server.on('GET', '/v1/me/economy', () => ({
    json: {
      ...inventory('100'),
      slots: [slot(1, '0'), slot(2, '3')],
      slotGroups: [
        { key: 'default', name: 'Default', capacity: 3, slots: [slot(1, '0'), slot(2, '3')] },
        { key: 'emotes', name: 'Emotes', capacity: 2, slots: [emote(1, '7'), emote(2, '0')] },
      ],
    },
  }));
  const krtu = await Krtuworks.initialize(options(server, { store: memoryStore() }));
  await krtu.signInAsGuest({ birthDate: '2000-01-01', acceptedTerms: 'TERMS:v1 PRIVACY:v2' });
  await krtu.ready();
  return { server, krtu };
}

test('the inventory lists every slot group with its slots; `slots` stays the default group\'s (control: an answer without groups reads as the one default group)', async () => {
  const { krtu } = await groupsServer();
  const inv = await krtu.economy.inventory();
  assert.deepEqual(inv.slots.map((s) => [s.group, s.index]), [['default', 1], ['default', 2]]);
  assert.deepEqual(inv.slotGroups.map((g) => [g.key, g.capacity, g.slots.map((s) => `${s.group}/${s.index}/${s.emptyVersion}`)]), [
    ['default', 3, ['default/1/0', 'default/2/3']],
    ['emotes', 2, ['emotes/1/7', 'emotes/2/0']],
  ]);
  const legacy = inventoryOf(inventory('1') as any, false);
  assert.deepEqual(legacy.slotGroups.map((g) => [g.key, g.slots.length]), [['default', 2]]);
  await krtu.shutdown();
});

test('a fill of a slot in another group is sent on the group\'s path with that group\'s version; the default group keeps its own path and body (control)', async () => {
  const { server, krtu } = await groupsServer();
  const answerFor = (group: string, index: number, call: any) => ({
    json: { slot: { ...slot(index, call.json.emptyVersion, call.json.itemKey) }, group, wallet: { currency: 'token', balance: '50' }, instanceId: '0193a000-0000-7000-8000-0000000000aa', replayed: false },
  });
  server.on('POST', '/v1/me/economy/slot-groups/emotes/slots/1/fill', (call) => answerFor('emotes', 1, call));
  server.on('POST', '/v1/me/economy/slots/1/fill', (call) => answerFor('default', 1, call));
  await krtu.economy.inventory();
  const fresh = await krtu.economy.fillSlot(1, 'wave', 'emotes');
  assert.equal(fresh.slot.group, 'emotes');
  const groupCall = server.calls.find((c) => c.path === '/v1/me/economy/slot-groups/emotes/slots/1/fill')!;
  assert.equal(groupCall.json.emptyVersion, '7', 'the version of the emotes slot, not the default slot 1');
  assert.deepEqual(Object.keys(groupCall.json).sort(), ['emptyVersion', 'itemKey', 'requestId']);
  await krtu.economy.fillSlot(1, 'sprint');
  const defaultCall = server.calls.find((c) => c.path === '/v1/me/economy/slots/1/fill')!;
  assert.equal(defaultCall.json.emptyVersion, '0');
  assert.deepEqual(Object.keys(defaultCall.json).sort(), ['emptyVersion', 'itemKey', 'requestId']);
  const kept = await krtu.economy.keptInventory();
  assert.equal(kept?.slotGroups.find((g) => g.key === 'emotes')?.slots[0].state, 'FILLED');
  assert.equal(kept?.slots[0].state, 'FILLED', 'the default slot is filled too, by its own fill');
  await krtu.shutdown();
});

test('slot 1 of two groups are two slots: two offline fills are pending side by side under their own groups and are sent again as they were (control: the same group joins)', async () => {
  const { server, krtu } = await groupsServer();
  await krtu.economy.inventory();
  const requests: Array<{ path: string; requestId: string }> = [];
  server.on('POST', '/v1/me/economy/slot-groups/emotes/slots/1/fill', (call) => {
    requests.push({ path: call.path, requestId: call.json.requestId });
    return { json: { slot: slot(1, call.json.emptyVersion, call.json.itemKey), group: 'emotes', wallet: { currency: 'token', balance: '50' }, instanceId: '0193a000-0000-7000-8000-0000000000aa', replayed: false } };
  });
  server.on('POST', '/v1/me/economy/slots/1/fill', (call) => {
    requests.push({ path: call.path, requestId: call.json.requestId });
    return { json: { slot: slot(1, call.json.emptyVersion, call.json.itemKey), group: 'default', wallet: { currency: 'token', balance: '50' }, instanceId: '0193a000-0000-7000-8000-0000000000bb', replayed: false } };
  });
  server.offline.add('/v1/me/economy/slot-groups/emotes/slots/1/fill');
  server.offline.add('/v1/me/economy/slots/1/fill');
  const both = Promise.allSettled([krtu.economy.fillSlot(1, 'wave', 'emotes'), krtu.economy.fillSlot(1, 'sprint')]);
  await wait(80);
  const pending = await krtu.economy.keptInventory();
  assert.deepEqual(pending?.slotGroups.map((g) => [g.key, g.slots.map((s) => s.pendingFill)]), [['default', [true, false]], ['emotes', [true, false]]], 'each group marks its own slot 1');
  server.offline.clear();
  await both;
  assert.equal(new Set(requests.map((r) => r.requestId)).size, 2, 'two requests of their own, one per group');
  assert.deepEqual(requests.map((r) => r.path).sort(), ['/v1/me/economy/slot-groups/emotes/slots/1/fill', '/v1/me/economy/slots/1/fill']);
  await krtu.shutdown();
});

test('a pending fill written before slot groups (no group in the record) is the default group\'s: a read sends it again on the old path with its request id', async () => {
  const server = new FakeServer();
  guestRoutes(server);
  server.on('GET', '/v1/me/economy', () => ({ json: inventory('100') }));
  const sent: Array<{ path: string; requestId: string }> = [];
  server.on('POST', '/v1/me/economy/slots/1/fill', (call) => {
    sent.push({ path: call.path, requestId: call.json.requestId });
    return { json: { slot: slot(1, call.json.emptyVersion, call.json.itemKey), wallet: { currency: 'token', balance: '50' }, instanceId: '0193a000-0000-7000-8000-0000000000aa', replayed: true } };
  });
  const store = memoryStore();
  const krtu = await Krtuworks.initialize(options(server, { store }));
  await krtu.signInAsGuest({ birthDate: '2000-01-01', acceptedTerms: 'TERMS:v1 PRIVACY:v2' });
  await krtu.ready();
  await krtu.economy.inventory();
  const key = `${(await store.keys('krtu:')).find((k) => /:economy:[^:]+$/.test(k))}:pending`;
  await store.set(key, [{ index: 1, itemKey: 'sprint', emptyVersion: '0', requestId: '0193a000-0000-7000-8000-0000000000ee', createdAt: Date.now() }]);
  const read = await krtu.economy.inventory();
  await wait(80);
  assert.equal(read.slots[0].pendingFill, true, 'the legacy record marks the default group\'s slot 1');
  assert.deepEqual(sent, [{ path: '/v1/me/economy/slots/1/fill', requestId: '0193a000-0000-7000-8000-0000000000ee' }]);
  await krtu.shutdown();
});

test('a purchase lists the item entries and the currency entries it granted', () => {
  const bought = purchaseOf({
    ...purchase('ord_dddddddddddddddddddd', 'SUCCEEDED'),
    granted: [
      { item: 'venues', scope: null, instanceIds: [], qty: 2 },
      { currency: 'coin', amount: 500 },
    ],
  });
  assert.deepEqual(bought.granted, [
    { item: 'venues', scope: null, instanceIds: [], qty: 2, currency: null, amount: null, insteadOf: null },
    { item: '', scope: null, instanceIds: [], qty: null, currency: 'coin', amount: 500, insteadOf: null },
  ]);
  assert.equal(purchaseOf(purchase('ord_eeeeeeeeeeeeeeeeeeee', 'FAILED')).granted, null);
});
