import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Clock } from '../src/clock.js';
import { resolveOptions } from '../src/config.js';
import { Identity, type IdentityChange } from '../src/identity.js';
import { IdentityNotices } from '../src/identity/notices.js';
import { Lifecycle, type LifecycleDeps } from '../src/lifecycle.js';
import { memoryStore } from '../src/store.js';
import { FakeServer, guestRoutes, options } from './fakeServer.js';

const GUEST = { birthDate: '2000-01-01', acceptedTerms: 'TERMS:v1 PRIVACY:v2' };
const SUBJECT = 'pw_guest_aaaaaaaaaaaa';

function newIdentity() {
  const server = new FakeServer();
  guestRoutes(server);
  server.on('POST', '/oidc/token/revocation', () => ({ status: 200 }));
  const store = memoryStore();
  const opts = resolveOptions({ ...options(server), store });
  return new Identity({ opts, store, fetch: server.fetch, clock: new Clock() });
}

test('a handler that signs in and out on the notice completes: the notices come in the order the state changed', async () => {
  const identity = newIdentity();
  const told: string[] = [];
  const calls: Promise<unknown>[] = [];
  identity.onChange((change) => {
    told.push(change.type);
    if (change.type === 'signed_out' && calls.length === 0) {
      calls.push(
        (async () => {
          await identity.signInAsGuest(GUEST);
          await identity.signOut();
        })(),
      );
    }
  });
  await identity.signInAsGuest(GUEST);
  await identity.signOut();
  await Promise.all(calls);
  assert.deepEqual(told, ['guest', 'signed_out', 'guest', 'signed_out']);
  assert.equal(identity.player, null);
});

test('a handler that causes another notice does not get it ahead of the one it is handling: the next listener hears them in the order the state changed', async () => {
  const identity = newIdentity();
  const first: string[] = [];
  const second: string[] = [];
  identity.onChange((change) => {
    first.push(change.type);
    if (change.type === 'guest') identity.noteMerging(SUBJECT, true);
  });
  identity.onChange((change) => second.push(change.type));
  await identity.signInAsGuest(GUEST);
  assert.deepEqual(first, ['guest', 'merging']);
  assert.deepEqual(second, ['guest', 'merging'], 'the second listener hears the sign-in before the merge it caused');
});

test('a sign-in racing a late sign-out: the sign-out notice never arrives after the newer sign-in', async () => {
  for (const sign of ['out first', 'in first']) {
    const identity = newIdentity();
    await identity.signInAsGuest(GUEST);
    const ticket = await identity.beginSignOut();
    const told: string[] = [];
    identity.onChange((change: IdentityChange) => told.push(change.type));
    if (sign === 'out first') {
      const out = identity.finishSignOut(ticket);
      const again = identity.signInAsGuest(GUEST);
      await Promise.all([out, again]);
    } else {
      const again = identity.signInAsGuest(GUEST);
      const out = identity.finishSignOut(ticket);
      await Promise.all([out, again]);
    }
    assert.ok(identity.player, `${sign}: the newer sign-in plays`);
    assert.equal(told[told.length - 1], 'guest', `${sign}: the last notice is the sign-in (${told.join(', ')})`);
    assert.equal(told.filter((type) => type === 'signed_out').length <= 1, true);
  }
});

test('control: a handler that does nothing hears the same sequence', async () => {
  const identity = newIdentity();
  const told: string[] = [];
  identity.onChange((change) => told.push(change.type));
  await identity.signInAsGuest(GUEST);
  identity.noteMerging(SUBJECT, true);
  identity.noteMerging(SUBJECT, false);
  await identity.signOut();
  assert.deepEqual(told, ['guest', 'merging', 'merging', 'signed_out']);
});

/** A lifecycle over a real notice queue; every other part does nothing, and each arrival is counted. */
function lifecycleOver(notices: IdentityNotices) {
  const arrivals = { count: 0 };
  const identity = {
    onChange: (listener: (change: IdentityChange) => void) => notices.onChange(listener),
    onDeleted: (listener: (subject: string) => void) => notices.onDeleted(listener),
    heard: () => notices.heard(),
  } as unknown as LifecycleDeps['identity'];
  const lifecycle = new Lifecycle({
    identity,
    sessions: { close: () => undefined } as unknown as LifecycleDeps['sessions'],
    announcements: { playerChanged: () => undefined },
    sessionsOn: () => false,
    flush: async () => undefined,
    forgetPlayer: () => undefined,
    erasure: {} as LifecycleDeps['erasure'],
    sweepErased: async () => undefined,
    resetBackoff: () => undefined,
    settle: async () => {
      arrivals.count += 1;
    },
  });
  lifecycle.listen();
  return { lifecycle, arrivals };
}

const ARRIVED: IdentityChange = { type: 'guest', player: { kind: 'guest', subject: SUBJECT, username: null, picture: null }, created: true };
const turns = () => new Promise((resolve) => setImmediate(resolve));

test('ready waits for the arrival of a sign-in whose notice waits behind an identity section open elsewhere; control: with none open the arrival is done when it returns', async () => {
  const held = new IdentityNotices();
  const { lifecycle, arrivals } = lifecycleOver(held);
  let release!: () => void;
  const section = held.locked('krtu-test-section', () => new Promise<void>((resolve) => (release = resolve)));
  await turns();
  held.tell(ARRIVED);
  let returned = false;
  const readying = lifecycle.ready().then(() => {
    returned = true;
  });
  await turns();
  await turns();
  assert.equal(returned, false, 'ready waits while the sign-in notice is not yet heard');
  assert.equal(arrivals.count, 0);
  release();
  await section;
  await readying;
  assert.equal(arrivals.count, 1, 'the arrival the notice started is done when ready returns');

  const free = new IdentityNotices();
  const control = lifecycleOver(free);
  free.tell(ARRIVED);
  await control.lifecycle.ready();
  assert.equal(control.arrivals.count, 1);
});
