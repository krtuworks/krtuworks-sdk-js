import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Clock } from '../src/clock.js';
import { resolveOptions } from '../src/config.js';
import { isKrtuworksError } from '../src/errors.js';
import { Identity } from '../src/identity.js';
import { memoryStore } from '../src/store.js';
import { FakeServer, guestRoutes, options, tokenAnswer } from './fakeServer.js';

const SUB = 'pw_guest_aaaaaaaaaaaa';

async function guestWhoseRefreshIsRefused(why: string) {
  const server = new FakeServer();
  guestRoutes(server);
  const store = memoryStore();
  const opts = resolveOptions({ ...options(server), store });
  const identity = new Identity({ opts, store, fetch: server.fetch, clock: new Clock() });
  await identity.signInAsGuest({ birthDate: '2000-01-01', acceptedTerms: 'TERMS:v1 PRIVACY:v2' });
  const changes: string[] = [];
  identity.onChange((c) => changes.push(c.type));
  const challenges = () => server.count('POST', '/oidc/device-key/challenge');
  const before = challenges();
  const grant = (call: { form: URLSearchParams | null }) => call.form!.get('grant_type') ?? '';
  let keyAnswer: (() => { status?: number; json?: unknown }) | null = null;
  server.on('POST', '/oidc/token', (call) => {
    if (grant(call) === 'refresh_token') return { status: 400, json: { error: 'invalid_grant', error_description: why } };
    return keyAnswer ? keyAnswer() : { json: tokenAnswer(SUB) };
  });
  return { server, identity, changes, keyGrants: () => challenges() - before, answerKeyWith: (f: () => { status?: number; json?: unknown }) => (keyAnswer = f) };
}

const invalidGrant = (why: string) => () => ({ status: 400, json: { error: 'invalid_grant', error_description: why } });

test('a guest whose refresh is refused keeps the sign-in while the device-key grant has no answer (network, 5xx, 429), and the error is thrown', async () => {
  for (const kind of ['network', '503', '429']) {
    const t = await guestWhoseRefreshIsRefused('grant request is invalid');
    if (kind === 'network') t.server.offline.add('/oidc/device-key/challenge');
    else t.answerKeyWith(() => ({ status: Number(kind), json: { error: { code: kind === '429' ? 'rate_limited' : 'server_error', message: 'x' } } }));
    await assert.rejects(t.identity.accessToken(true), (e: unknown) => !isKrtuworksError(e, 'signed_out'), kind);
    assert.ok(t.identity.player, `${kind}: still signed in`);
    assert.deepEqual(t.changes, [], `${kind}: nothing told to the game`);
  }
});

test('a guest whose device-key grant answers account_merged tells the game merged and waits for the merge check', async () => {
  const t = await guestWhoseRefreshIsRefused('grant request is invalid');
  t.answerKeyWith(invalidGrant('account_merged'));
  await assert.rejects(t.identity.accessToken(true), (e: unknown) => isKrtuworksError(e, 'account_merged'));
  assert.equal(t.identity.player, null);
  assert.deepEqual(t.changes, ['merged']);
  assert.deepEqual(await t.identity.waitingOwners(), [SUB]);
});

test('a guest whose device-key grant answers app_suspended keeps the tokens and gets the error (control: another refusal signs out and tells the game)', async () => {
  const frozen = await guestWhoseRefreshIsRefused('grant request is invalid');
  frozen.answerKeyWith(invalidGrant('app_suspended'));
  await assert.rejects(frozen.identity.accessToken(true), (e: unknown) => isKrtuworksError(e, 'invalid_grant'));
  assert.ok(frozen.identity.player);
  assert.deepEqual(frozen.changes, []);
  const other = await guestWhoseRefreshIsRefused('grant request is invalid');
  other.answerKeyWith(invalidGrant('the key is unknown'));
  await assert.rejects(other.identity.accessToken(true), (e: unknown) => isKrtuworksError(e, 'signed_out'));
  assert.equal(other.identity.player, null);
  assert.deepEqual(other.changes, ['signed_out']);
});

test('a refresh refused sanctioned or account_deletion_pending drops a guest without a device-key grant (control: a plain refusal makes one)', async () => {
  for (const [why, change] of [['sanctioned', 'sanctioned'], ['account_deletion_pending', 'deletion_pending']] as const) {
    const t = await guestWhoseRefreshIsRefused(why);
    await assert.rejects(t.identity.accessToken(true), (e: unknown) => isKrtuworksError(e, why));
    assert.equal(t.identity.player, null);
    assert.deepEqual(t.changes, [change]);
    assert.equal(t.keyGrants(), 0, why);
  }
  const plain = await guestWhoseRefreshIsRefused('grant request is invalid');
  await plain.identity.accessToken(true);
  assert.equal(plain.keyGrants(), 1);
  assert.ok(plain.identity.player);
});

test('a token answer whose access token is empty or not a string is refused as invalid_response', async () => {
  for (const access of ['', 12345, { a: 1 }, null]) {
    const server = new FakeServer();
    guestRoutes(server);
    server.on('POST', '/oidc/token', () => ({ json: { access_token: access, token_type: 'Bearer' } }));
    const store = memoryStore();
    const identity = new Identity({ opts: resolveOptions({ ...options(server), store }), store, fetch: server.fetch, clock: new Clock() });
    await assert.rejects(identity.signInAsGuest({ birthDate: '2000-01-01', acceptedTerms: 'TERMS:v1 PRIVACY:v2' }), (e: unknown) => isKrtuworksError(e, 'invalid_response'), JSON.stringify(access));
    assert.equal(identity.player, null);
  }
});
