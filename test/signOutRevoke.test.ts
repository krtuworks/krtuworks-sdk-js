import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Krtuworks } from '../src/client.js';
import { memoryStore } from '../src/store.js';
import { FakeServer, options, tokenAnswer, verifyProof } from './fakeServer.js';

const TERMS = { birthDate: '2000-01-01', acceptedTerms: 'TERMS:v1 PRIVACY:v2' };
const ACCOUNT = 'pw_acct_aaaaaaaaaaaa';
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * A server that keeps grants the way the identity server does: one live grant per player and app that a new sign-in reuses, a refresh token
 * that belongs to a grant, and a revocation that ends the whole grant of the token it names, at the moment the server processes it.
 */
function grantServer() {
  const server = new FakeServer();
  const grants = new Map<string, { player: string; alive: boolean }>();
  const tokens = new Map<string, string>();
  const liveOf = new Map<string, string>();
  const keys = new Map<string, string>();
  const state = {
    /** The revocations wait here before their effect (and, with `answerLate`, only the answer waits). */
    hold: null as null | { reached: () => void; open: Promise<void>; effectFirst: boolean },
    revoked: [] as string[],
    grantsMade: 0,
    nonce: null as string | null,
  };
  let nonce = 0;
  let n = 0;
  server.on('POST', '/oidc/device-key/challenge', () => ({ json: { nonce: `n${(nonce += 1)}`.padEnd(43, 'x'), expires_in: 60 } }));
  server.on('POST', '/oidc/token', (call) => {
    const grant = call.form!.get('grant_type');
    const issue = (player: string, extra: Record<string, unknown> = {}): Record<string, unknown> => {
      let id = liveOf.get(player);
      if (!id || !grants.get(id)!.alive) {
        state.grantsMade += 1;
        id = `g${state.grantsMade}`;
        grants.set(id, { player, alive: true });
        liveOf.set(player, id);
      }
      const answer = tokenAnswer(player, extra);
      n += 1;
      const refresh = `rt-${n}`;
      tokens.set(refresh, id);
      return { ...answer, refresh_token: refresh };
    };
    if (grant === 'authorization_code') return { json: issue(ACCOUNT, { nonce: state.nonce, preferred_username: 'x' }) };
    if (grant === 'urn:krtuworks:params:oauth:grant-type:device-key') {
      const { payload } = verifyProof(call.form!.get('assertion')!);
      const player = keys.get(payload.key_thumbprint) ?? `pw_guest_${String(keys.size + 1).padStart(12, '0')}`;
      keys.set(payload.key_thumbprint, player);
      return { json: { ...issue(player), created: true } };
    }
    if (grant === 'refresh_token') {
      const id = tokens.get(call.form!.get('refresh_token')!);
      const g = id ? grants.get(id) : undefined;
      if (!g?.alive) return { status: 400, json: { error: 'invalid_grant', error_description: 'grant request is invalid' } };
      const answer = tokenAnswer(g.player);
      n += 1;
      const refresh = `rt-${n}`;
      tokens.set(refresh, id!);
      return { json: { ...answer, refresh_token: refresh } };
    }
    return { status: 400, json: { error: 'unsupported_grant_type' } };
  });
  server.on('POST', '/oidc/token/revocation', async (call) => {
    const token = call.form!.get('token')!;
    state.revoked.push(token);
    const kill = () => {
      const id = tokens.get(token);
      if (id) grants.get(id)!.alive = false;
    };
    const hold = state.hold;
    state.hold = null;
    if (!hold) kill();
    else {
      hold.reached();
      if (hold.effectFirst) kill();
      await hold.open;
      if (!hold.effectFirst) kill();
    }
    return { status: 200, json: {} };
  });
  /** The next revocation waits before its effect on the grant (or, with `effectFirst`, only its answer waits). */
  const holdNextRevocation = (effectFirst = false) => {
    let reachedNow!: () => void;
    const reached = new Promise<void>((r) => (reachedNow = r));
    let release!: () => void;
    const open = new Promise<void>((r) => (release = r));
    state.hold = { reached: reachedNow, open, effectFirst };
    return { reached, release };
  };
  return { server, state, holdNextRevocation, grants };
}

async function playing() {
  const world = grantServer();
  const store = memoryStore();
  const krtu = await Krtuworks.initialize(options(world.server, { store }));
  return { ...world, store, krtu };
}

test('a revocation still on its way when the same player signs in again does not end the new session: its next refresh works (control: nothing held)', async () => {
  for (const held of [true, false]) {
    const { krtu, holdNextRevocation } = await playing();
    const first = await krtu.signInAsGuest(TERMS);
    const gate = held ? holdNextRevocation() : null;
    const signingOut = krtu.signOut();
    if (gate) await gate.reached;
    else await signingOut;
    const again = krtu.signInAsGuest();
    await wait(40);
    gate?.release();
    await signingOut;
    const second = await again;
    assert.equal(second.subject, first.subject, 'the same player');
    await krtu['p'].identity.accessToken(true);
    assert.equal(krtu.player?.subject, first.subject, `held ${held}: the new session survives a refresh`);
    await krtu.shutdown();
  }
});

test('a revocation whose answer only is late: the same player signs in after it and keeps the session', async () => {
  const { krtu, holdNextRevocation } = await playing();
  const first = await krtu.signInAsGuest(TERMS);
  const gate = holdNextRevocation(true);
  const signingOut = krtu.signOut();
  await gate.reached;
  const again = krtu.signInAsGuest();
  await wait(40);
  gate.release();
  await signingOut;
  assert.equal((await again).subject, first.subject);
  await krtu['p'].identity.accessToken(true);
  assert.equal(krtu.player?.subject, first.subject);
  await krtu.shutdown();
});

test('control: another player signing in while a revocation is held is not touched, and the revocation ends only the old grant', async () => {
  const { krtu, store, holdNextRevocation, grants } = await playing();
  const first = await krtu.signInAsGuest(TERMS);
  const gate = holdNextRevocation();
  const signingOut = krtu.signOut();
  await gate.reached;
  for (const key of await store.keys('krtu:buried.test.web:deviceKey')) await store.delete(key);
  const other = krtu.signInAsGuest(TERMS);
  await wait(40);
  gate.release();
  await signingOut;
  const second = await other;
  assert.notEqual(second.subject, first.subject);
  await krtu['p'].identity.accessToken(true);
  assert.equal(krtu.player?.subject, second.subject);
  assert.deepEqual([...grants.values()].map((g) => g.alive), [false, true], 'only the old grant ended');
  await krtu.shutdown();
});

/** The player comes back through the sign-in page: the code is exchanged for tokens on the grant the server keeps for the account. */
async function webSignIn(krtu: Krtuworks, state: { nonce: string | null }): Promise<string> {
  const q = new URL(await krtu.signInUrl({ carryGuest: false })).searchParams;
  state.nonce = q.get('nonce');
  return (await krtu.completeSignIn(`https://play.example/callback?code=c&state=${q.get('state')}`)).subject;
}

test('an account signing in again while its sign-out revocation is held keeps the new session: the next refresh works (control: not held)', async () => {
  for (const held of [true, false]) {
    const { krtu, state, holdNextRevocation } = await playing();
    assert.equal(await webSignIn(krtu, state), ACCOUNT);
    const gate = held ? holdNextRevocation() : null;
    const signingOut = krtu.signOut();
    if (gate) await gate.reached;
    else await signingOut;
    const again = webSignIn(krtu, state);
    await wait(40);
    gate?.release();
    await signingOut;
    assert.equal(await again, ACCOUNT);
    await krtu['p'].identity.accessToken(true);
    assert.equal(krtu.player?.subject, ACCOUNT, `held ${held}: the new session survives a refresh`);
    await krtu.shutdown();
  }
});

test('an account signing in again while only the answer of its revocation is late keeps the session', async () => {
  const { krtu, state, holdNextRevocation } = await playing();
  await webSignIn(krtu, state);
  const gate = holdNextRevocation(true);
  const signingOut = krtu.signOut();
  await gate.reached;
  const again = webSignIn(krtu, state);
  await wait(40);
  gate.release();
  await signingOut;
  await again;
  await krtu['p'].identity.accessToken(true);
  assert.equal(krtu.player?.subject, ACCOUNT);
  await krtu.shutdown();
});
