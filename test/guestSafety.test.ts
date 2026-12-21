import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Krtuworks } from '../src/client.js';
import { Clock } from '../src/clock.js';
import { resolveOptions } from '../src/config.js';
import { isKrtuworksError } from '../src/errors.js';
import { Identity } from '../src/identity.js';
import { memoryStore, type KrtuStore } from '../src/store.js';
import { KrtuworksUi, type UiAnswer, type UiHost, type UiScreen } from '../src/ui/core.js';
import { FakeServer, fakeJwt, guestRoutes, options, tokenAnswer } from './fakeServer.js';
import { faultyStore } from './storeFaults.js';

const TERMS = { birthDate: '2000-01-01', acceptedTerms: 'TERMS:v1 PRIVACY:v2' };
const KEY = 'krtu:buried.test.web:deviceKey';
const TOKENS = 'krtu:buried.test.web:tokens';
const GUEST = 'pw_guest_aaaaaaaaaaaa';
const OTHER = 'pw_other_bbbbbbbbbbbb';
const ACCOUNT = 'pw_acct_bbbbbbbbbbbb';
const grantOf = (call: { form: URLSearchParams | null }) => call.form!.get('grant_type') ?? '';

type Routes = Map<string, (c: never) => unknown>;
const routesOf = (server: FakeServer) => (server as unknown as { routes: Routes }).routes;

function configRoute(server: FakeServer): void {
  server.on('GET', '/v1/apps/buried/config', () => ({ json: { appId: 'app_x', environment: 'TEST', platform: 'WEB', version: '1.0', config: {}, switches: [], serverTime: new Date().toISOString() }, headers: { etag: '"v1"' } }));
}

/** The token route, with switches for the refusals and the sign-in code exchange these cases need. */
function controls(server: FakeServer) {
  const ctl = { refuseKeyOnce: false, refuseRefresh: false, account: null as { nonce: string | null } | null };
  const original = routesOf(server).get('POST /oidc/token')!;
  server.on('POST', '/oidc/token', (call) => {
    const grant = grantOf(call);
    if (grant === 'authorization_code') return { json: tokenAnswer(ACCOUNT, { nonce: ctl.account?.nonce ?? null, preferred_username: 'x' }) } as never;
    if (grant === 'refresh_token' && ctl.refuseRefresh) return { status: 400, json: { error: 'invalid_grant', error_description: 'grant request is invalid' } } as never;
    if (grant.endsWith('device-key') && ctl.refuseKeyOnce) {
      ctl.refuseKeyOnce = false;
      return { status: 400, json: { error: 'invalid_grant', error_description: 'The device key proof was refused: the challenge is unknown, used or expired.' } } as never;
    }
    return original(call as never) as never;
  });
  return ctl;
}

async function rig(store: KrtuStore = memoryStore()) {
  const server = new FakeServer();
  guestRoutes(server);
  configRoute(server);
  server.on('POST', '/v1/me/merge-check', () => ({ json: { confirmed: false } }));
  const ctl = controls(server);
  return { server, store, ctl, krtu: await Krtuworks.initialize(options(server, { store })) };
}

async function comeBackFromSignIn(krtu: Krtuworks, ctl: ReturnType<typeof controls>, carryGuest: boolean) {
  const q = new URL(await krtu.signInUrl({ carryGuest })).searchParams;
  ctl.account = { nonce: q.get('nonce') };
  await krtu.completeSignIn(`https://play.example/callback?code=c&state=${q.get('state')}`);
  return q;
}

test('a sign-in that did not carry the guest does not make it wait: playing as that guest again keeps its key (control: a carried sign-in the server confirms drops the key)', async () => {
  for (const carry of [false, true]) {
    const { server, store, ctl, krtu } = await rig();
    const guest = await krtu.signInAsGuest(TERMS);
    await krtu.ready();
    const q = await comeBackFromSignIn(krtu, ctl, carry);
    assert.equal(q.has('krtu_guest'), false === carry ? false : q.has('krtu_guest'));
    await krtu.ready();
    assert.deepEqual(await krtu['p'].identity.waitingOwners(), carry ? [guest.subject] : [], carry ? 'the carried guest waits for the merge check' : 'nobody waits');
    if (carry) {
      server.on('POST', '/v1/me/merge-check', () => ({ json: { confirmed: true } }));
      await krtu['p'].arrival.settle();
      assert.equal(await store.get(KEY), undefined, 'the merge is confirmed: the retired key goes');
      assert.deepEqual(await krtu['p'].identity.waitingOwners(), []);
      continue;
    }
    await krtu.signOut();
    assert.equal((await krtu.signInAsGuest()).subject, guest.subject, 'the same guest plays again');
    await krtu.ready();
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(await store.get(KEY), 'the key of the guest who plays stays');
    assert.deepEqual(await krtu['p'].identity.waitingOwners(), []);
  }
});

test('an entry that names the player who plays now is dropped without touching the key', async () => {
  const { store, krtu } = await rig();
  const guest = await krtu.signInAsGuest(TERMS);
  const identity = krtu['p'].identity as Identity;
  const meta = await identity.meta();
  meta.waitingOwners = [guest.subject];
  await store.set('krtu:buried.test.web:meta', meta);
  await krtu['p'].arrival.settle();
  assert.deepEqual(await identity.waitingOwners(), []);
  assert.ok(await store.get(KEY));
});

test('starting over: a refused key that another client opened since is not dropped; a key nobody opened is (control)', async () => {
  for (const otherSignsIn of [true, false]) {
    const server = new FakeServer();
    guestRoutes(server);
    configRoute(server);
    const ctl = controls(server);
    const store = memoryStore();
    const a = await Krtuworks.initialize(options(server, { store }));
    const b = await Krtuworks.initialize(options(server, { store }));
    const g = await b.signInAsGuest(TERMS);
    await b.signOut();
    ctl.refuseKeyOnce = true;
    let thumb = '';
    await assert.rejects(a.signInAsGuest(), (e: unknown) => {
      if (!isKrtuworksError(e, 'device_key_refused')) return false;
      thumb = String(e.details.keyThumbprint);
      return true;
    });
    if (otherSignsIn) assert.equal((await b.signInAsGuest()).subject, g.subject);
    await a.startNewGuest(thumb);
    if (otherSignsIn) assert.ok(await store.get(KEY), 'the key of the guest who plays in the other client stays');
    else assert.equal(await store.get(KEY), undefined, 'nobody opened it: it goes');
  }
});

test('starting over while a guest is signed in keeps the key; so does a retry that opened the guest after the refusal (control: signed out and refused, it goes)', async () => {
  const { store, ctl, krtu } = await rig();
  await krtu.signInAsGuest(TERMS);
  await krtu.startNewGuest();
  assert.ok(await store.get(KEY), 'a signed-in guest keeps its key');
  await krtu.signOut();
  ctl.refuseKeyOnce = true;
  let thumb = '';
  await assert.rejects(krtu.signInAsGuest(), (e: unknown) => {
    if (!isKrtuworksError(e, 'device_key_refused')) return false;
    thumb = String(e.details.keyThumbprint);
    return true;
  });
  assert.equal((await krtu.signInAsGuest()).kind, 'guest', 'the retry opens the guest');
  await krtu.signOut();
  await krtu.startNewGuest();
  await krtu.startNewGuest(thumb);
  assert.ok(await store.get(KEY), 'a retry that succeeded since the refusal ends the question');
  ctl.refuseKeyOnce = true;
  await assert.rejects(krtu.signInAsGuest(), (e: unknown) => isKrtuworksError(e, 'device_key_refused'));
  await krtu.startNewGuest();
  assert.equal(await store.get(KEY), undefined, 'control: a refused key nobody opened since goes');
});

test('a sign-in cannot carry a guest whose key is gone: it does not start (control: carryGuest false starts)', async () => {
  const { store, krtu } = await rig();
  await krtu.signInAsGuest(TERMS);
  await store.delete(KEY);
  await assert.rejects(krtu.signInUrl(), (e: unknown) => isKrtuworksError(e, 'guest_carry_failed'));
  assert.ok(await krtu.signInUrl({ carryGuest: false }));
});

test('a sign-in the player starts while the background guest grant holds the lock wins: the guest is not used', async () => {
  const server = new FakeServer();
  guestRoutes(server);
  const store = memoryStore();
  const identity = new Identity({ opts: resolveOptions({ ...options(server), store }), store, fetch: server.fetch, clock: new Clock() });
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let first = true;
  server.on('POST', '/oidc/device-key/challenge', async () => {
    if (first) {
      first = false;
      await gate;
    }
    return { json: { nonce: 'n'.repeat(43), expires_in: 60 } };
  });
  const guest = identity.signInAsGuest(TERMS);
  await new Promise((r) => setTimeout(r, 10));
  const url = identity.beginSignIn();
  await new Promise((r) => setTimeout(r, 10));
  release();
  await assert.rejects(guest, (e: unknown) => isKrtuworksError(e, 'context_changed'));
  assert.equal(identity.player, null, 'no guest plays');
  assert.ok((await url).includes('/oidc/auth'), 'the sign-in goes on');
});

test('the terms screen: only an explicit accept sends the new terms (control: accept makes the guest)', async () => {
  for (const kind of ['offline', 'continue', 'accept'] as const) {
    const server = new FakeServer();
    configRoute(server);
    server.on('POST', '/oidc/device-key/challenge', () => ({ json: { nonce: 'n'.repeat(43), expires_in: 60 } }));
    const accepted: string[] = [];
    server.on('POST', '/oidc/token', (call) => {
      const terms = call.form!.get('accepted_terms');
      if (terms !== 'TERMS:v3 PRIVACY:v3') return { status: 400, json: { error: 'terms_required', error_description: 'Accept the current terms: TERMS:v3 PRIVACY:v3.' } };
      accepted.push(terms);
      return { json: tokenAnswer(GUEST) };
    });
    const krtu = await Krtuworks.initialize(options(server, { store: memoryStore() }));
    const host: UiHost = {
      show(screen: UiScreen) {
        const answer: UiAnswer = screen.kind === 'age' ? { kind: 'birth', year: 2000, month: 1, day: 1, accepted: true } : screen.kind === 'terms' ? { kind } : { kind: 'offline' };
        return { answer: Promise.resolve(answer), close: () => undefined };
      },
      remind: () => ({ answer: Promise.resolve('later' as const), close: () => undefined }),
    };
    const result = await new KrtuworksUi(krtu, host, { now: () => new Date('2026-06-01T12:00:00Z') }).ensurePlayer();
    assert.equal(accepted.length, kind === 'accept' ? 1 : 0, kind);
    assert.equal(result.status, kind === 'accept' ? 'signedIn' : 'offline', kind);
  }
});

test('created is true only for the grant that made the guest: not for a key whose first answer was lost, nor a refused first try (control)', async () => {
  const { server, krtu } = await rig();
  const heard: boolean[] = [];
  krtu.onIdentityChange((c) => c.type === 'guest' && heard.push(c.created));
  let lose = true;
  const original = routesOf(server).get('POST /oidc/token')!;
  server.on('POST', '/oidc/token', (call) => {
    const answer = original(call as never) as { status?: number };
    if (grantOf(call).endsWith('device-key') && lose && (answer.status ?? 200) === 200) {
      lose = false;
      return { status: 503, json: { error: 'server_error' } } as never;
    }
    return answer as never;
  });
  await assert.rejects(krtu.signInAsGuest(TERMS));
  await krtu.signInAsGuest();
  assert.deepEqual(heard, [false], 'the first answer may have made the guest: not new');
  const fresh = await rig();
  const refused: boolean[] = [];
  fresh.krtu.onIdentityChange((c) => c.type === 'guest' && refused.push(c.created));
  await assert.rejects(fresh.krtu.signInAsGuest({ birthDate: '2000-01-01', acceptedTerms: 'TERMS:v0 PRIVACY:v0' }), (e: unknown) => isKrtuworksError(e, 'terms_required'));
  await fresh.krtu.signInAsGuest(TERMS);
  assert.deepEqual(refused, [true], 'a refusal made no guest: the next grant creates it');
  const older = await rig();
  const first = routesOf(older.server).get('POST /oidc/token')!;
  older.server.on('POST', '/oidc/token', (call) => {
    const answer = first(call as never) as { json?: Record<string, unknown> };
    if (answer.json) delete answer.json.created;
    return answer as never;
  });
  const told: boolean[] = [];
  older.krtu.onIdentityChange((c) => c.type === 'guest' && told.push(c.created));
  await older.krtu.signInAsGuest(TERMS);
  assert.deepEqual(told, [false], 'an answer without the field says no');
});

test('a guest whose refresh finds the account deleted ends with account_deleted', async () => {
  const { server, krtu } = await rig();
  await krtu.signInAsGuest(TERMS);
  const original = routesOf(server).get('POST /oidc/token')!;
  server.on('POST', '/oidc/token', (call) => (grantOf(call) === 'refresh_token' || grantOf(call).endsWith('device-key') ? ({ status: 400, json: { error: 'invalid_grant', error_description: 'account_deleted' } } as never) : (original(call as never) as never)));
  await assert.rejects(krtu['p'].identity.accessToken(true), (e: unknown) => isKrtuworksError(e, 'account_deleted'));
});

test('the merging flag belongs to one player: another player does not inherit it', async () => {
  const { krtu } = await rig();
  await krtu.signInAsGuest(TERMS);
  const identity = krtu['p'].identity as Identity;
  const heard: string[] = [];
  identity.onChange((c) => c.type === 'merging' && heard.push(c.state));
  identity.noteMerging(OTHER, true);
  assert.deepEqual(heard, [], 'a call of another player says nothing about this one');
  identity.noteMerging(GUEST, true);
  assert.deepEqual(heard, ['started']);
  await krtu.signOut();
  await krtu.signInAsGuest();
  identity.noteMerging(GUEST, true);
  assert.deepEqual(heard, ['started', 'started'], 'the player who comes next starts without the flag');
});

test('finishing a sign-in that promotes the guest: a key that cannot be removed does not cost the tokens, and is removed later (control: the key goes when the store works)', async () => {
  for (const refuses of [true, false]) {
    const server = new FakeServer();
    guestRoutes(server);
    configRoute(server);
    const ctl = controls(server);
    const store = faultyStore(memoryStore());
    const krtu = await Krtuworks.initialize(options(server, { store }));
    await krtu.signInAsGuest(TERMS);
    await krtu.ready();
    const q = new URL(await krtu.signInUrl()).searchParams;
    ctl.account = { nonce: q.get('nonce') };
    // The server keeps the guest's subject for the promoted account.
    const original = routesOf(server).get('POST /oidc/token')!;
    server.on('POST', '/oidc/token', (call) => (grantOf(call) === 'authorization_code' ? ({ json: tokenAnswer(GUEST, { nonce: q.get('nonce'), preferred_username: 'x' }) } as never) : (original(call as never) as never)));
    if (refuses) store.failOnce((op, key) => op === 'delete' && key === KEY);
    const player = await krtu.completeSignIn(`https://play.example/callback?code=c&state=${q.get('state')}`);
    assert.equal(player.kind, 'account', 'the player is signed in');
    assert.equal((await store.get<{ kind: string }>(TOKENS))?.kind, 'account', 'the account tokens are stored');
    if (refuses) {
      assert.ok(await store.get(KEY), 'the key stays for now');
      await krtu['p'].identity.signInAsGuest().catch(() => undefined);
    }
    assert.equal(await store.get(KEY), undefined, 'the retired key is gone');
  }
});

test('a late account_deleted for a player who already left erases that player and nothing of the one who plays now (control: the current player ends)', async () => {
  const { store, krtu } = await rig();
  const a = await krtu.signInAsGuest(TERMS);
  krtu.track('button', { name: 'a' });
  await krtu['p'].events.persist();
  const prefix = 'krtu:buried.test.web:events:';
  const owned = async (subject: string) => (await store.keys(`${prefix}${subject}`)).length > 0;
  assert.equal(await owned(a.subject), true);
  // Another tab signs OTHER in; this one takes it up.
  const exp = Math.floor(Date.now() / 1000) + 600;
  await store.set(TOKENS, { kind: 'guest', subject: OTHER, username: null, picture: null, accessToken: fakeJwt({ sub: OTHER, aud: 'devapi', exp, scope: 'app:player' }), accessExpiresAt: exp * 1000, refreshToken: 'rt-other' });
  await krtu['p'].identity.credentials(true).catch(() => undefined);
  assert.equal(krtu.player?.subject, OTHER);
  krtu.track('button', { name: 'b' });
  await krtu['p'].events.persist();
  const heard: string[] = [];
  krtu.onIdentityChange((c) => heard.push(c.type));
  await krtu['p'].identity.markDeleted(a.subject);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(await owned(a.subject), false, "the left player's data is erased");
  assert.equal(await owned(OTHER), true, "the current player's data stays");
  assert.equal(krtu.player?.subject, OTHER, 'the current player plays on');
  assert.deepEqual(heard, [], 'the game is not told of a sign-out');
  await krtu['p'].identity.markDeleted(OTHER);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(krtu.player, null, 'control: a 401 for the current player ends the session');
  assert.equal(await owned(OTHER), false);
});

test('a birth date without the terms the game showed is refused and makes no grant (control: with the terms one grant carries both)', async () => {
  const { server, store, krtu } = await rig();
  await assert.rejects(krtu.signInAsGuest({ birthDate: '2000-01-01' }), (e: unknown) => isKrtuworksError(e, 'birth_date_required'));
  assert.equal(server.count('POST', '/oidc/token'), 0, 'no grant call');
  assert.equal(krtu.player, null);
  assert.equal(await store.get('krtu:buried.test.web:meta'), undefined, 'nothing is kept as if the player had accepted');
  await krtu.signInAsGuest(TERMS);
  const grants = server.calls.filter((c) => c.path === '/oidc/token' && grantOf(c).endsWith('device-key'));
  assert.equal(grants.length, 1, 'one grant');
  assert.equal(grants[0]!.form!.get('birth_date'), TERMS.birthDate);
  assert.equal(grants[0]!.form!.get('accepted_terms'), TERMS.acceptedTerms);
});

test('a late account_deleted while this instance still plays the deleted player erases that player, ends it here and follows the store (control: the player who plays now stays)', async () => {
  const { store, krtu } = await rig();
  const a = await krtu.signInAsGuest(TERMS);
  krtu.track('button', { name: 'a' });
  await krtu['p'].events.persist();
  const prefix = 'krtu:buried.test.web:events:';
  const owned = async (subject: string) => (await store.keys(`${prefix}${subject}`)).length > 0;
  assert.equal(await owned(a.subject), true);
  // Another tab moved the store to OTHER; this instance has not read it yet and still plays A.
  const exp = Math.floor(Date.now() / 1000) + 600;
  await store.set(TOKENS, { kind: 'guest', subject: OTHER, username: null, picture: null, accessToken: fakeJwt({ sub: OTHER, aud: 'devapi', exp, scope: 'app:player' }), accessExpiresAt: exp * 1000, refreshToken: 'rt-other' });
  assert.equal(krtu.player?.subject, a.subject, 'memory still holds the deleted player');
  const heard: Array<{ type: string; subject?: string }> = [];
  krtu.onIdentityChange((c) => heard.push({ type: c.type, subject: c.type === 'signed_out' ? c.subject : undefined }));
  await krtu['p'].identity.markDeleted(a.subject);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(await owned(a.subject), false, "the deleted player's data is erased");
  assert.deepEqual(heard.filter((h) => h.type === 'signed_out'), [{ type: 'signed_out', subject: a.subject }], 'the game is told the player is gone');
  assert.equal(krtu.player?.subject, OTHER, 'the instance follows the store');
  krtu.track('button', { name: 'b' });
  await krtu['p'].events.persist();
  assert.equal(await owned(OTHER), true, "the other player's data stays");
  assert.equal(await owned(a.subject), false);
});
