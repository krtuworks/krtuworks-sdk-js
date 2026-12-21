import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Krtuworks } from '../src/client.js';
import { isKrtuworksError } from '../src/errors.js';
import { memoryStore, type KrtuStore } from '../src/store.js';
import { FakeServer, guestRoutes, options } from './fakeServer.js';

const TERMS = { birthDate: '2000-01-01', acceptedTerms: 'TERMS:v1 PRIVACY:v2' };
const PREFIX = 'krtu:buried.test.web:';
const KEY = `${PREFIX}deviceKey`;
const META = `${PREFIX}meta`;
const TOKENS = `${PREFIX}tokens`;
const grantOf = (call: { form: URLSearchParams | null }) => call.form!.get('grant_type') ?? '';

/** A guest signed in whose server then refuses its refresh and its key with `why`, over a store that refuses the named calls while `broken` holds. */
async function setup(why: string, refused: (op: 'set' | 'delete', key: string) => boolean) {
  const base = memoryStore();
  const state = { broken: false };
  const store: KrtuStore = {
    get: (key) => base.get(key),
    keys: (prefix) => base.keys(prefix),
    set: async (key, value) => {
      if (state.broken && refused('set', key)) throw new Error('refused');
      await base.set(key, value);
    },
    delete: async (key) => {
      if (state.broken && refused('delete', key)) throw new Error('refused');
      await base.delete(key);
    },
  };
  const server = new FakeServer();
  guestRoutes(server);
  const krtu = await Krtuworks.initialize(options(server, { store }));
  await krtu.signInAsGuest(TERMS);
  await krtu.ready();
  const heard: Array<{ type: string; reason?: string; subject?: string }> = [];
  krtu.onIdentityChange((c) => heard.push(c as never));
  const original = (server as unknown as { routes: Map<string, (c: never) => unknown> }).routes.get('POST /oidc/token')!;
  const refuse = { on: true };
  server.on('POST', '/oidc/token', (call) => {
    if (!refuse.on) return original(call as never) as never;
    return { status: 400, json: { error: 'invalid_grant', error_description: grantOf(call) === 'refresh_token' ? 'grant request is invalid' : why } };
  });
  state.broken = true;
  return { krtu, store, heard, refuse, state, base };
}

const told = (heard: Array<{ type: string }>, type: string) => heard.filter((c) => c.type === type);

for (const [name, refused] of [
  ['the key delete', (op: string, key: string) => op === 'delete' && key === KEY],
  ['the meta save', (op: string, key: string) => op === 'set' && key === META],
  ['the token delete', (op: string, key: string) => op === 'delete' && key === TOKENS],
] as const) {
  test(`a deleted guest while the store refuses ${name}: the player ends in this process, the game is told once, the rest is done on the next guest call`, async () => {
    const t = await setup('account_deleted', refused as never);
    if (name === 'the meta save') {
      // The age answers are only kept while a request is pending; make one so the save has something to clear.
      t.state.broken = false;
      const meta = (await t.base.get<Record<string, unknown>>(META)) ?? { epoch: 0, waitingOwners: [] };
      await t.base.set(META, { ...meta, guestRequest: TERMS });
      t.state.broken = true;
    }
    await assert.rejects(t.krtu['p'].identity.accessToken(true), (e: unknown) => isKrtuworksError(e, 'account_deleted'));
    assert.equal(t.krtu.player, null, 'no player is left in memory');
    assert.equal(told(t.heard, 'signed_out').length, 1, 'one sign-out event');
    assert.equal(told(t.heard, 'signed_out')[0]!.reason, 'account_deleted');
    t.state.broken = false;
    t.refuse.on = false;
    await assert.rejects(t.krtu.signInAsGuest(), (e: unknown) => isKrtuworksError(e, 'birth_date_required'));
    const fresh = await t.base.get<{ known: boolean; subject: string | null }>(KEY);
    assert.equal(fresh?.subject ?? null, null, 'the deleted guest key is dropped by the retry (only a new, unknown key may stand)');
    assert.equal((await t.base.get<{ guestRequest: unknown }>(META))?.guestRequest ?? null, null, 'the kept age answers are dropped');
    assert.equal(told(t.heard, 'signed_out').length, 1, 'the retry tells nothing again');
  });
}

test('a deleted guest while the store keeps refusing the key: asking again does not tell the game a second time', async () => {
  const t = await setup('account_deleted', (op, key) => op === 'delete' && key === KEY);
  await assert.rejects(t.krtu['p'].identity.accessToken(true), (e: unknown) => isKrtuworksError(e, 'account_deleted'));
  await assert.rejects(t.krtu.signInAsGuest(), (e: unknown) => isKrtuworksError(e, 'device_key_refused'));
  assert.equal(t.krtu.player, null);
  assert.equal(told(t.heard, 'signed_out').length, 1);
});

test('a deleted guest on a store that works: one sign-out event, no key, no tokens left (control)', async () => {
  const t = await setup('account_deleted', () => false);
  await assert.rejects(t.krtu['p'].identity.accessToken(true), (e: unknown) => isKrtuworksError(e, 'account_deleted'));
  assert.equal(t.krtu.player, null);
  assert.equal(told(t.heard, 'signed_out').length, 1);
  assert.equal(await t.base.get(KEY), undefined);
  assert.equal(await t.base.get(TOKENS), undefined);
});

test('a merged guest while the store refuses the meta save: the player still ends and the game hears it once (control: a working store records the owner)', async () => {
  for (const broken of [true, false]) {
    const t = await setup('account_merged', (op, key) => broken && op === 'set' && key === META);
    await assert.rejects(t.krtu['p'].identity.accessToken(true), (e: unknown) => isKrtuworksError(e, 'account_merged'));
    assert.equal(t.krtu.player, null);
    assert.equal(told(t.heard, 'merged').length, 1);
    t.state.broken = false;
    const owners = await t.krtu['p'].identity.waitingOwners();
    assert.equal(owners.length, 1, 'the owner still waits for its merge check');
  }
});
