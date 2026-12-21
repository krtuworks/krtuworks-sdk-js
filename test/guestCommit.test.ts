import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Krtuworks } from '../src/client.js';
import type { IdentityChange } from '../src/identity.js';
import { memoryStore } from '../src/store.js';
import { FakeServer, guestRoutes, options } from './fakeServer.js';
import { faultyStore } from './storeFaults.js';

const A = 'pw_guest_aaaaaaaaaaaa';
const CLIENT = 'krtu:buried.test.web';
const TOKENS = `${CLIENT}:tokens`;
const KEY = `${CLIENT}:deviceKey`;
const TERMS = { birthDate: '2000-01-01', acceptedTerms: 'TERMS:v1 PRIVACY:v2' };

async function open() {
  const store = faultyStore(memoryStore());
  const server = new FakeServer();
  guestRoutes(server, A);
  const krtu = await Krtuworks.initialize(options(server, { store }));
  const events: IdentityChange[] = [];
  krtu.onIdentityChange((c) => events.push(c));
  return { krtu, store, events };
}

const guests = (events: IdentityChange[]) => events.filter((e) => e.type === 'guest');

test('a read of the device key that fails after the guest is signed in does not fail the call: one result, one event, the session is stored (control: no fault gives the same)', async () => {
  for (const fault of [true, false]) {
    const { krtu, store, events } = await open();
    let tokensWritten = false;
    if (fault) {
      store.failOnce((op, key) => {
        if (op === 'set' && key === TOKENS) tokensWritten = true;
        return tokensWritten && op === 'get' && key === KEY;
      });
    }
    const player = await krtu.signInAsGuest(TERMS);
    assert.equal(player.subject, A, `fault ${fault}: the call returns the player`);
    assert.equal(guests(events).length, 1, `fault ${fault}: the subscriber is told once`);
    assert.ok(await store.get(TOKENS), `fault ${fault}: the session is stored`);
    const again = await krtu.signInAsGuest();
    assert.equal(again.subject, A);
    assert.equal(guests(events).length, 1, `fault ${fault}: asking again does not tell again, nor make another guest`);
    await krtu.shutdown();
  }
});

test('a store that refuses the session itself does not fail the call either: the guest plays from memory, told once', async () => {
  const { krtu, store, events } = await open();
  const original = store.set.bind(store);
  store.set = async (key, value) => {
    if (key === TOKENS) throw new Error('the store refused the session');
    await original(key, value);
  };
  const player = await krtu.signInAsGuest(TERMS);
  assert.equal(player.subject, A);
  assert.equal(guests(events).length, 1);
  assert.equal(krtu.player?.subject, A);
  assert.equal(await store.get(TOKENS), undefined, 'nothing was stored: the call still succeeded');
  const again = await krtu.signInAsGuest();
  assert.equal(again.subject, A);
  assert.equal(guests(events).length, 1);
  await krtu.shutdown();
});
