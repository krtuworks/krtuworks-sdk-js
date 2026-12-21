import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Krtuworks } from '../src/client.js';
import { isKrtuworksError } from '../src/errors.js';
import { withLock } from '../src/locks.js';
import { memoryStore, type KrtuStore } from '../src/store.js';
import { KrtuworksUi, type UiAnswer, type UiHost, type UiScreen } from '../src/ui/core.js';
import { FakeServer, guestRoutes, options, tokenAnswer } from './fakeServer.js';
import { faultyStore } from './storeFaults.js';

const TERMS = { birthDate: '2000-01-01', acceptedTerms: 'TERMS:v1 PRIVACY:v2' };
const PREFIX = 'krtu:buried.test.web:';
const META = `${PREFIX}meta`;
const KEY = `${PREFIX}deviceKey`;
const TOKENS = `${PREFIX}tokens`;
const LOCK = `${PREFIX}identity`;
const GUEST = 'pw_guest_aaaaaaaaaaaa';
const X = 'pw_acct_xxxxxxxxxxxx';
const A = 'pw_acct_aaaaaaaaaaaa';

type Handler = (c: never) => unknown;
const routesOf = (server: FakeServer) => (server as unknown as { routes: Map<string, Handler> }).routes;
const grantOf = (call: { form: URLSearchParams | null }) => call.form!.get('grant_type') ?? '';
const waitingOf = async (store: KrtuStore) => (await store.get<{ waitingOwners: string[] }>(META))?.waitingOwners ?? [];

function configRoute(server: FakeServer): void {
  server.on('GET', '/v1/apps/buried/config', () => ({ json: { appId: 'app_x', environment: 'TEST', platform: 'WEB', version: '1.0', config: {}, switches: [], serverTime: new Date().toISOString() }, headers: { etag: '"v1"' } }));
}

/** A server whose code exchange answers for the account the test names next, and whose grants a refresh or a revocation acts on as a whole. */
function rig() {
  const server = new FakeServer();
  guestRoutes(server);
  configRoute(server);
  server.on('POST', '/v1/me/merge-check', () => ({ json: { confirmed: false } }));
  server.on('GET', '/v1/me/telemetry-opt-out', () => ({ json: { optedOut: false, updatedAt: null } }));
  const state = { account: A, nonce: null as string | null, grantOfToken: new Map<string, string>(), revokedGrants: new Set<string>() };
  const original = routesOf(server).get('POST /oidc/token')!;
  server.on('POST', '/oidc/token', (call) => {
    const grant = grantOf(call);
    const answer = (sub: string, extra: Record<string, unknown> = {}) => {
      const a = tokenAnswer(sub, extra);
      state.grantOfToken.set(String(a.refresh_token), `grant:${sub}`);
      return { json: a } as never;
    };
    if (grant === 'authorization_code') return answer(state.account, { nonce: state.nonce });
    if (grant === 'refresh_token') {
      const given = (call as never as { form: URLSearchParams }).form.get('refresh_token')!;
      const owner = state.grantOfToken.get(given);
      if (owner !== undefined && state.revokedGrants.has(owner)) return { status: 400, json: { error: 'invalid_grant', error_description: 'grant request is invalid' } } as never;
      return answer(owner?.slice('grant:'.length) ?? GUEST);
    }
    const out = original(call as never) as { json?: Record<string, unknown> };
    if (out.json && typeof out.json.refresh_token === 'string') state.grantOfToken.set(out.json.refresh_token, `grant:${GUEST}`);
    return out as never;
  });
  server.on('POST', '/oidc/token/revocation', (call) => {
    const owner = state.grantOfToken.get((call as never as { form: URLSearchParams }).form.get('token')!);
    if (owner) state.revokedGrants.add(owner);
    return { status: 200 } as never;
  });
  return { server, state };
}

async function comeBack(krtu: Krtuworks, state: { account: string; nonce: string | null }, sub: string, carryGuest: boolean): Promise<void> {
  const q = new URL(await krtu.signInUrl({ carryGuest })).searchParams;
  state.account = sub;
  state.nonce = q.get('nonce');
  await krtu.completeSignIn(`https://play.example/callback?code=c&state=${q.get('state')}`);
}

test('a guest carried by a tab that still holds it waits for the merge check, though another tab signed in meanwhile (control: a sign-in that did not carry it leaves the list empty)', async () => {
  for (const carry of [true, false]) {
    const { server, state } = rig();
    const store = memoryStore();
    const tab1 = await Krtuworks.initialize(options(server, { store }));
    await tab1.signInAsGuest(TERMS);
    const tab2 = await Krtuworks.initialize(options(server, { store }));
    assert.equal(tab2.player?.subject, GUEST);
    // Tab 2 signs in to X without the guest; tab 1 has not read the store yet and still plays the guest.
    await comeBack(tab2, state, X, false);
    assert.equal(tab1.player?.subject, GUEST);
    await comeBack(tab1, state, A, carry);
    assert.deepEqual(await waitingOf(store), carry ? [GUEST] : [], carry ? 'the carried guest waits' : 'nothing waits');
    await tab1.shutdown();
    await tab2.shutdown();
  }
});

test('a sign-in whose proof is by the key of another guest than the one playing does not start (control: the key of the guest playing starts it)', async () => {
  const { server } = rig();
  const store = memoryStore();
  const krtu = await Krtuworks.initialize(options(server, { store }));
  await krtu.signInAsGuest(TERMS);
  assert.ok(await krtu.signInUrl(), 'control: the key of the guest playing');
  const key = (await store.get<Record<string, unknown>>(KEY))!;
  await store.set(KEY, { ...key, subject: 'pw_guest_otherrrrrrrr' });
  await assert.rejects(krtu.signInUrl(), (e: unknown) => isKrtuworksError(e, 'context_changed'));
  await krtu.shutdown();
});

test('a sign-in whose meta record the store refuses after the code was spent still keeps the account tokens and owes the waiting guest (control: a store that works records it)', async () => {
  for (const refuses of [true, false]) {
    const { server, state } = rig();
    const store = faultyStore(memoryStore());
    const krtu = await Krtuworks.initialize(options(server, { store }));
    await krtu.signInAsGuest(TERMS);
    const q = new URL(await krtu.signInUrl()).searchParams;
    state.account = A;
    state.nonce = q.get('nonce');
    if (refuses) store.failOnce((op, key) => op === 'set' && key === META);
    const player = await krtu.completeSignIn(`https://play.example/callback?code=c&state=${q.get('state')}`);
    assert.equal(player.subject, A);
    assert.equal((await store.get<{ subject: string }>(TOKENS))?.subject, A, 'the account tokens are stored');
    assert.equal(krtu.player?.subject, A);
    const owed = await krtu['p'].identity.meta();
    assert.deepEqual(owed.waitingOwners, [GUEST], refuses ? 'the guest is owed to the list' : 'the guest waits');
    await krtu.shutdown();
  }
});

test('a sign-out whose flush overlaps a new sign-in of the same player does not revoke the grant the new session lives on (control: a sign-in of another player, and a plain sign-out, revoke)', async () => {
  for (const order of ['same', 'other', 'alone'] as const) {
    const { server, state } = rig();
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    server.on('POST', '/v1/events', async (call) => {
      if (order !== 'alone') await held;
      const body = JSON.parse(new TextDecoder().decode(call.raw));
      return { json: { batchId: body.batchId, accepted: body.events.map((e: { id: string }) => e.id), duplicate: [], rejected: [], retry: [], telemetry: true } };
    });
    const krtu = await Krtuworks.initialize(options(server));
    await krtu.signInAsGuest(TERMS);
    await krtu.ready();
    krtu.track('screen_view', { screen: 'menu' });
    const out = krtu.signOut();
    if (order !== 'alone') {
      while (server.count('POST', '/v1/events') === 0) await new Promise((r) => setTimeout(r, 5));
      await comeBack(krtu, state, order === 'same' ? GUEST : A, false);
      release();
    }
    await out;
    const revoked = server.count('POST', '/oidc/token/revocation');
    assert.equal(revoked, order === 'same' ? 0 : 1, `${order}: revocations`);
    if (order !== 'alone') {
      await krtu['p'].identity.accessToken(true);
      assert.equal(krtu.player?.subject, order === 'same' ? GUEST : A, `${order}: the new session lives on its next call`);
    }
    await krtu.shutdown();
  }
});

test('the ready-made guest screen ends in a screen when the store refuses to start over, never in a throw (control: a store that works starts over)', async () => {
  for (const refuses of [true, false]) {
    const server = new FakeServer();
    guestRoutes(server);
    configRoute(server);
    const store = faultyStore(memoryStore());
    const krtu = await Krtuworks.initialize(options(server, { store }));
    await krtu.signInAsGuest(TERMS);
    await krtu.signOut();
    const original = routesOf(server).get('POST /oidc/token')!;
    let refuse = true;
    server.on('POST', '/oidc/token', (call) => (refuse ? ({ status: 400, json: { error: 'invalid_grant', error_description: 'device_key_revoked' } } as never) : (original(call as never) as never)));
    const shown: UiScreen[] = [];
    const replies: Array<() => UiAnswer> = [
      () => {
        if (refuses) store.failOnce((op, key) => op === 'delete' && key === KEY);
        return { kind: 'startOver' };
      },
      () => {
        refuse = false;
        return { kind: 'birth', year: 2000, month: 1, day: 1, accepted: true };
      },
    ];
    const host: UiHost = {
      show(screen) {
        shown.push(screen);
        return { answer: Promise.resolve((replies.shift() ?? (() => ({ kind: 'close' }) as unknown as UiAnswer))()), close: () => undefined };
      },
      remind: () => ({ answer: Promise.resolve('later' as const), close: () => undefined }),
    };
    const result = await new KrtuworksUi(krtu, host, { now: () => new Date('2026-06-01T12:00:00Z') }).ensurePlayer();
    assert.equal(result.status, refuses ? 'offline' : 'signedIn', `refuses ${refuses}`);
    assert.deepEqual(shown.map((s) => s.kind), refuses ? ['error', 'error'] : ['error', 'age'], `refuses ${refuses}: screens`);
    await krtu.shutdown();
  }
});

test('the epoch moves while the guest call waits for the lock: the guest is not used and the typed answers survive (control: no move makes the guest)', async () => {
  for (const move of [true, false]) {
    const { server } = rig();
    const store = memoryStore();
    const krtu = await Krtuworks.initialize(options(server, { store }));
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const holder = withLock(LOCK, () => held);
    const guest = krtu.signInAsGuest(TERMS);
    await new Promise((r) => setTimeout(r, 20));
    if (move) await store.set(META, { epoch: 7, waitingOwners: [], guestRequest: null });
    release();
    await holder;
    if (move) {
      await assert.rejects(guest, (e: unknown) => isKrtuworksError(e, 'context_changed'));
      assert.equal(krtu.player, null, 'the guest is not used');
      assert.deepEqual((await store.get<{ guestRequest: unknown }>(META))?.guestRequest, TERMS, 'the answers survive');
    } else {
      assert.equal((await guest).subject, GUEST);
    }
    await krtu.shutdown();
  }
});

test('a deleted guest whose key never learned its subject is told to the game once, without a subject', async () => {
  const { server } = rig();
  const store = memoryStore();
  const krtu = await Krtuworks.initialize(options(server, { store }));
  const heard: Array<{ reason?: string; subject?: string }> = [];
  krtu.onIdentityChange((c) => c.type === 'signed_out' && heard.push({ reason: c.reason, subject: c.subject }));
  server.on('POST', '/oidc/token', () => ({ status: 400, json: { error: 'invalid_grant', error_description: 'account_deleted' } }) as never);
  await assert.rejects(krtu.signInAsGuest(TERMS));
  assert.deepEqual(heard, [{ reason: 'account_deleted', subject: undefined }]);
  await krtu.shutdown();
});

test('a failure to sign the guest proof of a sign-in, of any kind, stops the sign-in with guest_carry_failed', async () => {
  const { server } = rig();
  const store = memoryStore();
  const krtu = await Krtuworks.initialize(options(server, { store }));
  await krtu.signInAsGuest(TERMS);
  const key = (await store.get<Record<string, unknown>>(KEY))!;
  await store.set(KEY, { ...key, privateKey: 'not a key' });
  await assert.rejects(krtu.signInUrl(), (e: unknown) => isKrtuworksError(e, 'guest_carry_failed'));
  assert.ok(await krtu.signInUrl({ carryGuest: false }), 'control: not carrying the guest needs no proof');
  await krtu.shutdown();
});

test('a deleted account that waits for a merge check leaves the waiting list with its data (control: another waiting owner stays)', async () => {
  const { server, state } = rig();
  const store = memoryStore();
  const krtu = await Krtuworks.initialize(options(server, { store }));
  await krtu.signInAsGuest(TERMS);
  await comeBack(krtu, state, A, true);
  const other = 'pw_guest_second00000';
  const meta = (await store.get<Record<string, unknown>>(META))!;
  await store.set(META, { ...meta, waitingOwners: [GUEST, other] });
  assert.deepEqual(await waitingOf(store), [GUEST, other]);
  await krtu['p'].identity.markDeleted(GUEST);
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(await waitingOf(store), [other]);
  await krtu.shutdown();
});
