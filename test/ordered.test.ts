import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Krtuworks } from '../src/client.js';
import { ORDERED_CHOICES, REFUND_PAGE_EVENTS, orderedOrderOf, type OrderedChoice, type RefundPageEvent } from '../src/economy.js';
import type { KrtuworksError } from '../src/errors.js';
import { memoryStore } from '../src/store.js';
import { FakeServer, guestRoutes, options } from './fakeServer.js';

const ID = 'prp_aaaaaaaaaaaaaaaaaaaa';
const BASE = '/v1/me/economy/ordered';

const order = (extra: Record<string, unknown> = {}) => ({
  id: ID,
  purchaseId: 'ord_aaaaaaaaaaaaaaaaaaaa',
  productKey: 'founder-pack',
  payment: 'PAID',
  right: 'VALID',
  preparation: 'PREPARING',
  stage: 'CHOICE',
  publish: 'NONE',
  readyOn: null,
  estimatedReady: '2027-01-10',
  choice: null,
  choices: ['WAIT', 'REFUND'],
  refundPage: null,
  refundConsent: null,
  rejectReason: null,
  ...extra,
});

async function setup() {
  const server = new FakeServer();
  guestRoutes(server);
  const krtu = await Krtuworks.initialize(options(server, { store: memoryStore() }));
  await krtu.signInAsGuest({ birthDate: '2000-01-01', acceptedTerms: 'TERMS:v1 PRIVACY:v2' });
  await krtu.ready();
  return { server, krtu };
}

const refusal = (status: number, code: string, extra: Record<string, unknown> = {}) => ({ status, json: { error: { code, message: code }, ...extra } });

test('the list reads every order with its app, environment and axes as the server sent them; an unknown axis value stays its own string (control: a known one reads the same way)', () => {
  const known = orderedOrderOf({ ...order(), appId: 'app_aaaaaaaaaaaaaaaaaaaa', environment: 'LIVE' });
  assert.equal(known.appId, 'app_aaaaaaaaaaaaaaaaaaaa');
  assert.equal(known.environment, 'LIVE');
  assert.equal(known.payment, 'PAID');
  assert.deepEqual(known.choices, ['WAIT', 'REFUND']);
  const odd = orderedOrderOf(order({ payment: 'PARTIALLY_REFUNDED', stage: 'EXTENDED', publish: 'SOON', choices: ['WAIT', 'SOMETHING_NEW'] }));
  assert.equal(odd.payment, 'PARTIALLY_REFUNDED');
  assert.equal(odd.stage, 'EXTENDED');
  assert.equal(odd.publish, 'SOON');
  assert.deepEqual(odd.choices, ['WAIT', 'SOMETHING_NEW']);
  const bare = orderedOrderOf(order());
  assert.equal(bare.appId, null);
  assert.equal(bare.refundConsent, null);
  assert.equal(bare.refundPage, null);
});

test('orderedOrders reads the list with the player token; the refund page and consent come through', async () => {
  const { krtu, server } = await setup();
  server.on('GET', BASE, () => ({
    json: {
      orders: [
        { appId: 'app_aaaaaaaaaaaaaaaaaaaa', environment: 'TEST', ...order({ refundPage: { way: 'STORE_SCREEN', pageUrl: null }, refundConsent: true }) },
        { appId: 'app_aaaaaaaaaaaaaaaaaaaa', environment: 'TEST', ...order({ id: 'prp_bbbbbbbbbbbbbbbbbbbb', stage: 'ON_TIME', readyOn: '2027-01-02', estimatedReady: null, choices: [] }) },
      ],
    },
  }));
  const orders = await krtu.economy.orderedOrders();
  assert.equal(orders.length, 2);
  assert.deepEqual(orders[0]!.refundPage, { way: 'STORE_SCREEN', pageUrl: null });
  assert.equal(orders[0]!.refundConsent, true);
  assert.equal(orders[1]!.readyOn, '2027-01-02');
  assert.deepEqual(orders[1]!.choices, []);
  assert.ok(server.calls.find((c) => c.path === BASE)!.headers.get('authorization')?.startsWith('Bearer '));
  await krtu.shutdown();
});

test('chooseOrdered posts the choice and answers changed with the order; the same choice again answers changed false (control)', async () => {
  const { krtu, server } = await setup();
  let chosen: string | null = null;
  server.on('POST', `${BASE}/${ID}/choice`, (call) => {
    const changed = chosen !== call.json.choice;
    chosen = call.json.choice;
    return { json: { changed, preparation: order({ choice: chosen, choices: chosen === 'WAIT' ? ['REFUND'] : [] }) } };
  });
  const first = await krtu.economy.chooseOrdered(ID, 'WAIT');
  assert.equal(server.calls.find((c) => c.path === `${BASE}/${ID}/choice`)!.json.choice, 'WAIT');
  assert.equal(first.changed, true);
  assert.equal(first.order.choice, 'WAIT');
  assert.deepEqual(first.order.choices, ['REFUND']);
  assert.equal((await krtu.economy.chooseOrdered(ID, 'WAIT')).changed, false);
  await krtu.shutdown();
});

test('a choice the order does not offer is refused with the server code and what is open; a choice offered goes through (control)', async () => {
  const { krtu, server } = await setup();
  server.on('POST', `${BASE}/${ID}/choice`, (call) => (call.json.choice === 'WAIT' ? { json: { changed: true, preparation: order({ choice: 'WAIT' }) } } : refusal(409, 'choice_not_offered', { choices: ['WAIT'] })));
  await assert.rejects(krtu.economy.chooseOrdered(ID, 'REFUND'), (err: KrtuworksError) => err.code === 'choice_not_offered' && err.status === 409 && JSON.stringify(err.details.choices) === '["WAIT"]');
  assert.equal((await krtu.economy.chooseOrdered(ID, 'WAIT')).changed, true);
  server.on('POST', '/v1/me/economy/ordered/prp_cccccccccccccccccccc/choice', () => refusal(404, 'preparation_not_found'));
  await assert.rejects(krtu.economy.chooseOrdered('prp_cccccccccccccccccccc', 'WAIT'), (err: KrtuworksError) => err.code === 'preparation_not_found');
  await krtu.shutdown();
});

test('a choice the SDK does not know is refused on the device and nothing is sent (control: each known choice is sent)', async () => {
  const { krtu, server } = await setup();
  server.on('POST', `${BASE}/${ID}/choice`, (call) => ({ json: { changed: true, preparation: order({ choice: call.json.choice }) } }));
  await assert.rejects(krtu.economy.chooseOrdered(ID, 'MAYBE' as OrderedChoice), TypeError);
  assert.equal(server.count('POST', `${BASE}/${ID}/choice`), 0);
  for (const choice of ORDERED_CHOICES) await krtu.economy.chooseOrdered(ID, choice);
  assert.equal(server.count('POST', `${BASE}/${ID}/choice`), ORDERED_CHOICES.length);
  await krtu.shutdown();
});

test('the refund consent is posted as a boolean; a store that does not ask is refused consent_not_asked; a non-boolean is not sent (controls)', async () => {
  const { krtu, server } = await setup();
  server.on('POST', `${BASE}/${ID}/refund-consent`, (call) => ({ json: { changed: true, preparation: order({ refundPage: { way: 'STORE_SCREEN', pageUrl: null }, refundConsent: call.json.consent }) } }));
  const given = await krtu.economy.setOrderedRefundConsent(ID, true);
  assert.equal(given.order.refundConsent, true);
  assert.equal((await krtu.economy.setOrderedRefundConsent(ID, false)).order.refundConsent, false);
  assert.deepEqual(server.calls.filter((c) => c.path === `${BASE}/${ID}/refund-consent`).map((c) => c.json.consent), [true, false]);
  await assert.rejects(krtu.economy.setOrderedRefundConsent(ID, 'yes' as unknown as boolean), TypeError);
  assert.equal(server.count('POST', `${BASE}/${ID}/refund-consent`), 2);
  server.on('POST', `${BASE}/${ID}/refund-consent`, () => refusal(409, 'consent_not_asked'));
  await assert.rejects(krtu.economy.setOrderedRefundConsent(ID, true), (err: KrtuworksError) => err.code === 'consent_not_asked');
  await krtu.shutdown();
});

test('every refund page event is reported and answers the order; a store the server refunds is refused refund_page_not_used and a cancel with no open sheet refund_page_not_open (controls: OPENED goes through)', async () => {
  const { krtu, server } = await setup();
  let open = false;
  server.on('POST', `${BASE}/${ID}/refund-page`, (call) => {
    if (call.json.event === 'OPENED') open = true;
    else if (call.json.event === 'CANCELED' && !open) return refusal(409, 'refund_page_not_open');
    else if (call.json.event === 'CANCELED') open = false;
    return { json: { preparation: order({ refundPage: { way: 'STORE_SCREEN', pageUrl: null } }) } };
  });
  await assert.rejects(krtu.economy.reportOrderedRefundPage(ID, 'CANCELED'), (err: KrtuworksError) => err.code === 'refund_page_not_open');
  const opened = await krtu.economy.reportOrderedRefundPage(ID, 'OPENED');
  assert.equal(opened.id, ID);
  assert.equal(opened.refundPage?.way, 'STORE_SCREEN');
  await krtu.economy.reportOrderedRefundPage(ID, 'CANCELED');
  await krtu.economy.reportOrderedRefundPage(ID, 'SUBMITTED');
  assert.deepEqual(server.calls.filter((c) => c.path === `${BASE}/${ID}/refund-page`).map((c) => c.json.event), ['CANCELED', 'OPENED', 'CANCELED', 'SUBMITTED']);
  await assert.rejects(krtu.economy.reportOrderedRefundPage(ID, 'CLOSED' as RefundPageEvent), TypeError);
  assert.equal(server.count('POST', `${BASE}/${ID}/refund-page`), 4);
  server.on('POST', `${BASE}/${ID}/refund-page`, () => refusal(409, 'refund_page_not_used'));
  await assert.rejects(krtu.economy.reportOrderedRefundPage(ID, 'OPENED'), (err: KrtuworksError) => err.code === 'refund_page_not_used');
  assert.deepEqual([...REFUND_PAGE_EVENTS], ['OPENED', 'SUBMITTED', 'CANCELED']);
  await krtu.shutdown();
});

test('with no player signed in the ordered calls are refused signed_out and nothing is sent', async () => {
  const server = new FakeServer();
  guestRoutes(server);
  const krtu = await Krtuworks.initialize(options(server, { store: memoryStore() }));
  await assert.rejects(krtu.economy.orderedOrders(), (err: KrtuworksError) => err.code === 'signed_out');
  assert.equal(server.count('GET', BASE), 0);
  await krtu.shutdown();
});
