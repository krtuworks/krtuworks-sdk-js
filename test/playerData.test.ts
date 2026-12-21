import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Krtuworks } from '../src/client.js';
import { createParts } from '../src/parts.js';
import { memoryStore } from '../src/store.js';
import { FakeServer, guestRoutes, options, type Reply } from './fakeServer.js';

const A = 'pw_guest_aaaaaaaaaaaa';
const CLIENT = 'krtu:buried.test.web';
const TERMS = { birthDate: '2000-01-01', acceptedTerms: 'TERMS:v1 PRIVACY:v2' };
const refusal = (status: number, code: string): Reply => ({ status, json: { error: { code, message: code } } });

/** The keys that hold the subject in their name or text (a longer name that begins with it is another subject). */
async function holding(store: ReturnType<typeof memoryStore>, subject: string): Promise<string[]> {
  const named = new RegExp(`(?<![A-Za-z0-9_-])${subject}(?![A-Za-z0-9_-])`);
  const found: string[] = [];
  for (const key of await store.keys('')) if (named.test(key) || named.test(JSON.stringify(await store.get(key)) ?? '')) found.push(key);
  return found.sort();
}

test('an account that is deleted leaves nothing of its player on the device, and another player\'s data stays', async () => {
  const server = new FakeServer();
  const store = memoryStore();
  guestRoutes(server, A);
  server.on('POST', '/v1/events', () => ({ json: { batchId: 'b', accepted: [], duplicate: [], rejected: [], retry: [], telemetry: true } }));
  server.on('POST', '/v1/me/progress', () => refusal(503, 'busy'));
  server.on('POST', '/v1/me/bug-reports', () => refusal(503, 'busy'));
  server.on('PUT', '/v1/apps/buried/files/save-1', () => refusal(503, 'busy'));
  server.on('PUT', '/v1/me/telemetry-opt-out', () => ({ json: { optedOut: true, updatedAt: null, consentVersion: 2 } }));
  server.on('GET', '/v1/me/economy', () => ({
    json: { enabled: true, capacity: 3, slots: [], pending: [], wallets: [{ currency: 'token', balance: '1' }], owned: [], season: null, purchaseBan: false, serverTime: new Date().toISOString() },
  }));
  const krtu = await Krtuworks.initialize(options(server, { store }));
  await krtu.signInAsGuest(TERMS);
  await krtu.ready();

  // The other player's data (a name that begins like the first player's) and, in the names the owners keep them under, the data of this player no call fills here.
  const other = `${A}x`;
  const templates = ['events:{p}', 'progress:{p}', 'economy:{p}', 'economy:{p}:flights', 'announcements:{p}', 'presence:{p}', 'entitlements:{p}', 'levels:{p}', 'optout:{p}', 'linkReminder:{p}', 'crashes:{p}:c1:', 'crashesFixed:{p}', 'bugsFixed:{p}'];
  const filledByCalls = new Set(['events:{p}', 'progress:{p}', 'economy:{p}', 'economy:{p}:flights', 'optout:{p}']);
  for (const template of templates) {
    await store.set(`${CLIENT}:${template.replace('{p}', other)}`, { owner: other });
    if (!filledByCalls.has(template)) await store.set(`${CLIENT}:${template.replace('{p}', A)}`, { owner: A });
  }

  krtu.track('screen_view', { screen: 'a' });
  await krtu.incrementStat('coins', 1);
  await krtu.reportBug({ category: 'OTHER', description: 'It broke.' });
  await assert.rejects(krtu.files.save('save-1', new Uint8Array([1]), { base: null }));
  await krtu.setTelemetryOptOut(true);
  await krtu.economy.inventory();

  const before = await holding(store, A);
  assert.ok(before.length >= 8, `control: the player's data is on the device before the account goes: ${before.join(', ')}`);
  const otherBefore = await holding(store, other);

  server.on('POST', '/v1/events', () => refusal(401, 'account_deleted'));
  krtu.track('screen_view', { screen: 'b' });
  await krtu.flush().catch(() => undefined);
  for (let i = 0; i < 200 && krtu.player; i += 1) await new Promise((r) => setTimeout(r, 20));
  assert.equal(krtu.player, null);
  await new Promise((r) => setTimeout(r, 100));

  // What stays: the device's own sign-in key (the device's, not the player's; it names the guest it was made for until the next guest is made).
  const after = (await holding(store, A)).filter((key) => key !== `${CLIENT}:identity` && !key.startsWith(`${CLIENT}:deviceKey`));
  assert.deepEqual(after, [], 'nothing of the deleted player stays');
  assert.deepEqual(await holding(store, other), otherBefore, "control: the other player's data is all there");
  await krtu.shutdown();
});

test('every owner of player data is in the list the lifecycle walks (control: the list holds more than the queues)', async () => {
  const server = new FakeServer();
  guestRoutes(server, A);
  const parts = createParts(options(server));
  assert.ok(parts.owners.length > 8);
  // The classes that keep per-player data on the device each have a `delete`; one that has it and is not in the list is never told.
  const kept = [parts.presence, parts.licences, parts.levels, parts.consent, parts.reminder, parts.economy];
  for (const owner of kept) assert.ok(parts.owners.includes(owner as never), `${owner.constructor.name} is not in the list`);
});
