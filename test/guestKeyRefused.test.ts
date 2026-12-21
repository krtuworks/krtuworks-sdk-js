import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Krtuworks } from '../src/client.js';
import { isKrtuworksError } from '../src/errors.js';
import { memoryStore, type KrtuStore } from '../src/store.js';
import { KrtuworksUi, type UiAnswer, type UiHost, type UiScreen } from '../src/ui/core.js';
import { FakeServer, guestRoutes, options } from './fakeServer.js';

const TERMS = { birthDate: '2000-01-01', acceptedTerms: 'TERMS:v1 PRIVACY:v2' };
const SUB = 'pw_guest_aaaaaaaaaaaa';
const KEY = 'krtu:buried.test.web:deviceKey';
const NOTE = 'krtu:buried.test.web:erasing';
const EVENTS = `krtu:buried.test.web:events:${SUB}`;

const grantOf = (call: { form: URLSearchParams | null }) => call.form!.get('grant_type') ?? '';

/** A guest signed in with events waiting, whose server then refuses both its refresh and its key grant with `why`. */
async function guestRefusedWith(why: string, store: KrtuStore = memoryStore()) {
  const server = new FakeServer();
  guestRoutes(server);
  server.on('GET', '/v1/apps/buried/config', () => ({ json: { appId: 'app_x', environment: 'TEST', platform: 'WEB', version: '1.0', config: {}, switches: [], serverTime: new Date().toISOString() }, headers: { etag: '"v1"' } }));
  const krtu = await Krtuworks.initialize(options(server, { store }));
  await krtu.signInAsGuest(TERMS);
  await krtu.ready();
  krtu.track('button', { name: 'pressed' });
  await krtu['p'].events.persist();
  const heard: Array<{ type: string; reason?: string; subject?: string }> = [];
  krtu.onIdentityChange((c) => heard.push(c as never));
  const refuse = { on: true };
  const original = (server as unknown as { routes: Map<string, (c: never) => unknown> }).routes.get('POST /oidc/token')!;
  server.on('POST', '/oidc/token', (call) => {
    if (!refuse.on) return original(call as never) as never;
    if (grantOf(call) === 'refresh_token') return { status: 400, json: { error: 'invalid_grant', error_description: 'grant request is invalid' } };
    return { status: 400, json: { error: 'invalid_grant', error_description: why } };
  });
  return { server, store, krtu, heard, refuse };
}

async function eventsWaiting(store: KrtuStore): Promise<boolean> {
  return (await store.keys('krtu:buried.test.web:events:')).length > 0;
}

test('a deleted guest: the key is dropped, everything of that player on the device goes, the game is told and the age screen comes again (control: a living guest keeps all of it)', async () => {
  const living = await guestRefusedWith('device_key_revoked');
  assert.equal(await eventsWaiting(living.store), true, 'the control has events waiting');
  await assert.rejects(living.krtu['p'].identity.accessToken(true), (e: unknown) => isKrtuworksError(e, 'signed_out'));
  assert.ok(await living.store.get(KEY), 'a key refused for another reason stays');
  assert.equal(await eventsWaiting(living.store), true, 'and so does the data of the guest');

  const gone = await guestRefusedWith('account_deleted');
  assert.equal(await eventsWaiting(gone.store), true);
  await assert.rejects(gone.krtu['p'].identity.accessToken(true), (e: unknown) => isKrtuworksError(e, 'account_deleted'));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(await gone.store.get(KEY), undefined, 'the key is dropped');
  assert.equal(await eventsWaiting(gone.store), false, 'the data of that player is gone');
  assert.deepEqual(
    gone.heard.filter((c) => c.type === 'signed_out').map((c) => [c.reason, c.subject]),
    [['account_deleted', SUB]],
    'the game is told once, with the player',
  );
  assert.equal(gone.krtu.player, null);
  gone.refuse.on = false;
  await assert.rejects(gone.krtu.signInAsGuest(), (e: unknown) => isKrtuworksError(e, 'birth_date_required'));
  const fresh = await gone.krtu.signInAsGuest(TERMS);
  assert.equal(fresh.kind, 'guest');
});

test('a deleted guest whose erasure note the store refuses keeps its key until the note is written: the next launch is told again and erases (control: a store that takes the note drops the key at once)', async () => {
  for (const noteRefused of [true, false]) {
    const base = memoryStore();
    let deny = false;
    const store: KrtuStore = {
      get: (key) => base.get(key),
      set: async (key, value) => {
        if (deny && key === NOTE) throw new Error('refused');
        await base.set(key, value);
      },
      delete: (key) => base.delete(key),
      keys: (prefix) => base.keys(prefix),
    };
    const gone = await guestRefusedWith('account_deleted', store);
    deny = noteRefused;
    await assert.rejects(gone.krtu['p'].identity.accessToken(true), (e: unknown) => isKrtuworksError(e, 'account_deleted'));
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(gone.heard.filter((c) => c.type === 'signed_out').map((c) => c.subject), [SUB], 'the game is told once');
    assert.equal(gone.krtu.player, null);
    const note = await store.get(NOTE);
    const key = await store.get(KEY);
    if (noteRefused) assert.ok(key && note === undefined, 'the key stays so that the next launch is told again');
    else assert.ok(key === undefined && note === undefined && !(await eventsWaiting(store)), 'control: with the note written the key goes and the erasure completes');
    await gone.krtu.shutdown();

    if (noteRefused) {
      deny = false;
      const next = await Krtuworks.initialize(options(gone.server, { store }));
      await next.ready();
      assert.equal(next.player?.subject, SUB, 'the next launch loads the identity that stayed');
      await assert.rejects(next['p'].identity.accessToken(true), (e: unknown) => isKrtuworksError(e, 'account_deleted'));
      await next.ready();
      assert.equal(await store.get(KEY), undefined, 'told again, the note is written and the key goes');
      assert.equal(await eventsWaiting(store), false, 'and the data of that player is erased');
      assert.equal(await store.get(NOTE), undefined);
      await next.shutdown();
    }
  }
});

test('a deleted guest found when the game starts again (no tokens, the key grant is refused) starts from the age screen with the key made new', async () => {
  const t = await guestRefusedWith('account_deleted');
  await t.krtu.signOut();
  t.heard.length = 0;
  await assert.rejects(t.krtu.signInAsGuest(), (e: unknown) => isKrtuworksError(e, 'birth_date_required'));
  assert.deepEqual(t.heard.filter((c) => c.type === 'signed_out').map((c) => c.reason), ['account_deleted']);
  const key = await t.store.get<{ known: boolean }>(KEY);
  assert.equal(key?.known, false, 'a new key waits for the age answers');
  await t.krtu.ready();
  assert.equal(await eventsWaiting(t.store), false);
});

test('a key refused for any other reason is never dropped and leaves a way out: try again, a Krtuworks ID, or a new guest the player chooses (control: the answer to Try again can sign the same guest in)', async () => {
  for (const why of ['device_key_revoked', 'device_key_not_for_app', 'This account cannot sign in.', 'something odd', 'account_merged']) {
    const t = await guestRefusedWith(why);
    await t.krtu.signOut();
    await assert.rejects(t.krtu.signInAsGuest(), (e: unknown) => isKrtuworksError(e, 'device_key_refused'), why);
    assert.ok(await t.store.get(KEY), `${why}: the key stays`);
    assert.equal(await eventsWaiting(t.store), true, `${why}: the data stays`);
  }
  const t = await guestRefusedWith('device_key_revoked');
  await t.krtu.signOut();
  await assert.rejects(t.krtu.signInAsGuest(), (e: unknown) => isKrtuworksError(e, 'device_key_refused'));
  t.refuse.on = false;
  assert.equal((await t.krtu.signInAsGuest()).subject, SUB, 'the same guest once the server opens it again');
  const other = await guestRefusedWith('device_key_revoked');
  await other.krtu.signOut();
  await assert.rejects(other.krtu.signInAsGuest(), (e: unknown) => isKrtuworksError(e, 'device_key_refused'));
  await other.krtu.startNewGuest();
  assert.equal(await other.store.get(KEY), undefined, 'the player chose to start over: the key goes');
  assert.equal(await eventsWaiting(other.store), true, 'what the device kept for the old guest stays');
  other.refuse.on = false;
  await assert.rejects(other.krtu.signInAsGuest(), (e: unknown) => isKrtuworksError(e, 'birth_date_required'));
});

test('the ready-made screen for a refused key offers a Krtuworks ID and a new guest besides trying again, and starting over keeps what the device kept for the old guest', async () => {
  const shown: UiScreen[] = [];
  let t: Awaited<ReturnType<typeof guestRefusedWith>>;
  const replies: Array<() => UiAnswer> = [
    () => ({ kind: 'retry' }),
    () => ({ kind: 'startOver' }),
    () => {
      t.refuse.on = false;
      return { kind: 'birth', year: 2000, month: 1, day: 1, accepted: true };
    },
  ];
  const host: UiHost = {
    show(screen) {
      shown.push(screen);
      return { answer: Promise.resolve(replies.shift()!()), close: () => undefined };
    },
    remind: () => ({ answer: Promise.resolve('later' as const), close: () => undefined }),
  };
  t = await guestRefusedWith('device_key_revoked');
  await t.krtu.signOut();
  const ui = new KrtuworksUi(t.krtu, host, { now: () => new Date('2026-06-01T12:00:00Z') });
  const result = await ui.ensurePlayer();
  assert.deepEqual(
    shown.map((s) => s.kind),
    ['error', 'error', 'age'],
  );
  const first = shown[0] as Extract<UiScreen, { kind: 'error' }>;
  assert.equal(first.signIn, true);
  assert.equal(first.startOver, true);
  assert.equal(first.retry, true);
  assert.match(first.message, /guest could not be opened/);
  assert.equal(result.status, 'signedIn');
  assert.equal(await eventsWaiting(t.store), true, 'what the device kept for the old guest stays');
});
