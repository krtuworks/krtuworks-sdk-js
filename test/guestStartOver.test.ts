import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Krtuworks } from '../src/client.js';
import { isKrtuworksError } from '../src/errors.js';
import { memoryStore } from '../src/store.js';
import { FakeServer, guestRoutes, options } from './fakeServer.js';
import { faultyStore } from './storeFaults.js';

const KEY = 'krtu:buried.test.web:deviceKey';
const TERMS = { birthDate: '2000-01-01', acceptedTerms: 'TERMS:v1 PRIVACY:v2' };
type Routes = Map<string, (c: never) => unknown>;

/** Three clients on one device (one shared store); `refuse()` makes the next device-key grant refused (a refusal a retry can undo). */
async function device() {
  const server = new FakeServer();
  guestRoutes(server);
  const routes = (server as unknown as { routes: Routes }).routes;
  const original = routes.get('POST /oidc/token')!;
  let refuse = 0;
  server.on('POST', '/oidc/token', (call) => {
    const grant = (call as { form: URLSearchParams }).form.get('grant_type') ?? '';
    if (grant.endsWith('device-key') && refuse > 0) {
      refuse -= 1;
      return { status: 400, json: { error: 'invalid_grant', error_description: 'The device key proof was refused: the challenge is unknown, used or expired.' } } as never;
    }
    return original(call as never) as never;
  });
  const store = faultyStore(memoryStore());
  const client = () => Krtuworks.initialize(options(server, { store }));
  /** The refusal screen's key and attempt number (what the ready-made screen passes back with the choice). */
  const screen = async (krtu: Krtuworks): Promise<{ thumbprint: string; attempt: number }> => {
    refuse = 1;
    let shown = { thumbprint: '', attempt: -1 };
    await assert.rejects(krtu.signInAsGuest(), (e: unknown) => {
      if (!isKrtuworksError(e, 'device_key_refused')) return false;
      shown = { thumbprint: String(e.details.keyThumbprint), attempt: Number(e.details.keyAttempt) };
      return true;
    });
    return shown;
  };
  const refused = async (krtu: Krtuworks): Promise<string> => (await screen(krtu)).thumbprint;
  return { store, client, refused, screen, refuseNext: () => (refuse = 1) };
}

type After = 'nobody' | 'otherInGame' | 'refusedClientLeft' | 'otherLeft';

const ROWS: Array<{ after: After; kept: boolean }> = [
  { after: 'nobody', kept: false },
  { after: 'otherInGame', kept: true },
  { after: 'refusedClientLeft', kept: true },
  { after: 'otherLeft', kept: true },
];

test('a stale "new guest" choice drops the key only when nobody opened it since the refusal (four rows, both call forms)', async () => {
  for (const form of ['with the key and attempt of the screen', 'with the key of the screen', 'without a key']) {
    for (const row of ROWS) {
      const { store, client, screen } = await device();
      const a = await client();
      const b = await client();
      await b.signInAsGuest(TERMS);
      await b.signOut();
      const { thumbprint, attempt } = await screen(a);
      if (row.after === 'otherInGame' || row.after === 'otherLeft') {
        await b.signInAsGuest();
        if (row.after === 'otherLeft') await b.signOut();
      }
      if (row.after === 'refusedClientLeft') {
        await a.signInAsGuest();
        await a.signOut();
      }
      if (form === 'without a key') await a.startNewGuest();
      else if (form === 'with the key of the screen') await a.startNewGuest(thumbprint);
      else await a.startNewGuest(thumbprint, attempt);
      assert.equal((await store.get(KEY)) !== undefined, row.kept, `${form} ${row.after}: the key ${row.kept ? 'stays' : 'goes'}`);
      // A new guest of the same device needs the age screen exactly when the key went.
      const next = await client();
      const outcome = await next.signInAsGuest().then(() => 'guest', (e: { code: string }) => e.code);
      assert.equal(outcome, row.kept ? 'guest' : 'birth_date_required', `${form} ${row.after}: the next sign-in without answers`);
    }
  }
});

test('a first attempt the store failed does not let the retry drop the key another client made after starting over (both call forms)', async () => {
  for (const form of ['with the key of the screen', 'without a key']) {
    for (const failure of ['read', 'delete']) {
      const { store, client, refused } = await device();
      const a = await client();
      const c = await client();
      const b = await client();
      await b.signInAsGuest(TERMS);
      await b.signOut();
      const k = await refused(a);
      await refused(c);
      await c.startNewGuest(k);
      await c.signInAsGuest(TERMS);
      await c.signOut();
      const k2 = (await store.get<{ thumbprint: string }>(KEY))!.thumbprint;
      assert.notEqual(k2, k);
      store.failOnce((op, key) => op === (failure === 'read' ? 'get' : 'delete') && key === KEY);
      const call = () => a.startNewGuest(form === 'without a key' ? undefined : k);
      await call().catch(() => undefined);
      await call();
      assert.equal((await store.get<{ thumbprint: string }>(KEY))?.thumbprint, k2, `${form} ${failure} failure first: the key of the newer guest stays`);
    }
  }
});

test('control: after a failed first attempt the retry still drops the refused key nobody opened', async () => {
  const { store, client, refused } = await device();
  const a = await client();
  const b = await client();
  await b.signInAsGuest(TERMS);
  await b.signOut();
  await refused(a);
  store.failOnce((op, key) => op === 'get' && key === KEY);
  await a.startNewGuest().catch(() => undefined);
  await a.startNewGuest();
  assert.equal(await store.get(KEY), undefined);
});

test('an old refusal screen cannot drop a key that was opened after it, even when a newer refusal of the same key came since (a screen of its own attempt can)', async () => {
  const { store, client, screen } = await device();
  const a = await client();
  const b = await client();
  await b.signInAsGuest(TERMS);
  await b.signOut();
  const first = await screen(a);
  await b.signInAsGuest();
  await b.signOut();
  const second = await screen(a);
  assert.equal(second.thumbprint, first.thumbprint);
  assert.ok(second.attempt > first.attempt);
  await a.startNewGuest(first.thumbprint, first.attempt);
  assert.ok(await store.get(KEY), 'the old screen leaves the key');
  // control: the screen of the newest refusal, nobody opened since, drops it
  await a.startNewGuest(second.thumbprint, second.attempt);
  assert.equal(await store.get(KEY), undefined);
});

test('a store that cannot take the count stops the attempt before the server is asked, and no count is lost to an older write (both orders of the failure)', async () => {
  const { store, client, screen } = await device();
  const a = await client();
  const b = await client();
  await b.signInAsGuest(TERMS);
  await b.signOut();
  const first = await screen(a);
  store.failOnce((op, key) => op === 'set' && key === KEY);
  await assert.rejects(b.signInAsGuest(), (e: unknown) => isKrtuworksError(e, 'storage_unavailable'));
  assert.equal(b.player, null, 'no guest opened with a count that was not kept');
  // the retry opens: its count is kept, so the old screen no longer drops the key (control: the failed attempt alone did not move the count past it)
  await b.signInAsGuest();
  await b.signOut();
  await a.startNewGuest(first.thumbprint, first.attempt);
  assert.ok(await store.get(KEY));
});

test('a choice whose attempt number is unknown, or a store that does not answer, keeps the key (control: the screen of an unopened refusal drops it)', async () => {
  const { store, client, screen } = await device();
  const a = await client();
  const other = await client();
  await other.signInAsGuest(TERMS);
  await other.signOut();
  const shown = await screen(a);
  await other.startNewGuest(shown.thumbprint);
  assert.ok(await store.get(KEY), 'a client that never saw this refusal and names no attempt changes nothing');
  store.failOnce((op, key) => op === 'get' && key === KEY);
  await a.startNewGuest(shown.thumbprint, shown.attempt).catch(() => undefined);
  assert.ok(await store.get(KEY), 'an unreadable key is kept');
  await a.startNewGuest(shown.thumbprint, shown.attempt);
  assert.equal(await store.get(KEY), undefined);
});
