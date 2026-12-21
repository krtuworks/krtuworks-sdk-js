import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createVerify } from 'node:crypto';
import { Clock } from '../src/clock.js';
import { resolveOptions } from '../src/config.js';
import { isKrtuworksError } from '../src/errors.js';
import { Identity } from '../src/identity.js';
import { memoryStore, type KrtuStore } from '../src/store.js';
import { StudioServer } from '../src/studioServer.js';
import { FakeServer, fakeJwt, guestRoutes, options, type Call } from './fakeServer.js';

const A = 'pw_guest_aaaaaaaaaaaa';
const B = 'pw_other_bbbbbbbbbbbb';
const TOKENS = 'krtu:buried.test.web:tokens';
const DEVICE_KEY = 'krtu:buried.test.web:server-device-key';
const STUDIO = 'https://game.example/api/ping';

/** The subject a call's Bearer or `subject_token` names. */
const subjectOf = (token: string): string => JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString()).sub;
const narrowOwner = (token: string): string => token.split(':')[1]!;

async function anotherTabSignsIn(store: KrtuStore, subject: string): Promise<void> {
  const exp = Math.floor(Date.now() / 1000) + 600;
  await store.set(TOKENS, {
    kind: 'guest',
    subject,
    username: null,
    picture: null,
    accessToken: fakeJwt({ sub: subject, aud: 'devapi', exp, scope: 'app:player' }),
    accessExpiresAt: exp * 1000,
    refreshToken: `rt-${subject}`,
  });
}

/** The player becomes `subject` the way another tab's sign-in makes it: this tab takes the stored tokens up. */
async function playerBecomes(rigged: Rig, subject: string): Promise<void> {
  await anotherTabSignsIn(rigged.store, subject);
  await rigged.identity.credentials(true);
  assert.equal(rigged.identity.player?.subject, subject);
}

interface Rig {
  server: FakeServer;
  identity: Identity;
  store: KrtuStore;
  studio: StudioServer;
  narrowFetches: Call[];
  refreshes: () => number;
  studioCalls: Call[];
}

async function rig(extra: { licenceTicket?: (identity: string) => Promise<string | Uint8Array>; platform?: string; narrow?: (call: Call, n: number) => { status?: number; json?: unknown } | null } = {}): Promise<Rig> {
  const server = new FakeServer();
  guestRoutes(server, A);
  const store = memoryStore();
  const opts = resolveOptions({ ...options(server), store, fetch: server.fetch, platform: extra.platform ?? 'WEB' });
  const clock = new Clock();
  const identity = new Identity({ opts, store, fetch: server.fetch, clock });
  await identity.signInAsGuest({ birthDate: '2000-01-01', acceptedTerms: 'TERMS:v1 PRIVACY:v2' });
  const narrowFetches: Call[] = [];
  const studioCalls: Call[] = [];
  server.on('POST', '/v1/server-token', (call) => {
    narrowFetches.push(call);
    const special = extra.narrow?.(call, narrowFetches.length);
    if (special) return special;
    const sub = subjectOf(call.form!.get('subject_token')!);
    return { json: { access_token: `narrow:${sub}:${narrowFetches.length}`, token_type: 'Bearer', expires_in: 300, audience: 'https://game.example', issued_token_type: 'urn:ietf:params:oauth:token-type:jwt' } };
  });
  server.on('POST', '/api/ping', (call) => {
    studioCalls.push(call);
    return { json: { ok: true } };
  });
  server.on('GET', '/api/ping', (call) => {
    studioCalls.push(call);
    return { json: { ok: true } };
  });
  const studio = new StudioServer({ opts, identity, store, fetchFn: server.fetch, clock, licenceTicket: extra.licenceTicket });
  const refreshes = () => server.calls.filter((c) => c.path === '/oidc/token' && c.form?.get('grant_type') === 'refresh_token').length;
  return { server, identity, store, studio, narrowFetches, studioCalls, refreshes };
}

test('the narrow token is asked for with the player token and the client id, cached for that player, and asked once at a time (control: another player gets another token)', async () => {
  const r = await rig();
  const [one, two] = await Promise.all([r.studio.token(), r.studio.token()]);
  assert.equal(one, two);
  assert.equal(r.narrowFetches.length, 1, 'two calls at once, one fetch');
  const call = r.narrowFetches[0]!;
  assert.equal(call.form!.get('client_id'), 'buried.test.web');
  assert.equal(subjectOf(call.form!.get('subject_token')!), A);
  assert.equal(call.headers.get('authorization'), null, 'a form with no custom header: no preflight in a browser');
  assert.equal(await r.studio.token(), one);
  assert.equal(r.narrowFetches.length, 1, 'cached');
  await playerBecomes(r, B);
  const other = await r.studio.token();
  assert.equal(narrowOwner(other), B);
  assert.equal(r.narrowFetches.length, 2);
});

test('the cache is cleared when the player changes: back to the same player a new token is asked for (control: without a change it is kept)', async () => {
  for (const changes of [true, false]) {
    const r = await rig();
    await r.studio.token();
    if (changes) {
      await playerBecomes(r, B);
      await playerBecomes(r, A);
    }
    await r.studio.token();
    assert.equal(r.narrowFetches.length, changes ? 2 : 1);
  }
});

test('a deleted account drops its token and nothing is asked for it (control: while the account stands the token is kept)', async () => {
  const r = await rig();
  const kept = await r.studio.token();
  assert.equal(await r.studio.token(), kept);
  await r.identity.markDeleted(A);
  await assert.rejects(r.studio.token(), (e: unknown) => isKrtuworksError(e, 'signed_out'));
  assert.equal(r.narrowFetches.length, 1);
});

test('a request carries the narrow token and the studio server gets nothing else of the player (control: a 200 keeps the token)', async () => {
  const r = await rig();
  const token = await r.studio.token();
  const answer = await r.studio.request(STUDIO, { method: 'POST', json: { a: 1 }, headers: { Authorization: 'Bearer forged', 'x-game': '1' } });
  assert.equal(answer.status, 200);
  const sent = r.studioCalls[0]!;
  assert.equal(sent.headers.get('authorization'), `Bearer ${token}`, 'the game cannot put another token in');
  assert.equal(sent.headers.get('x-game'), '1');
  assert.deepEqual(sent.json, { a: 1 });
  assert.equal(sent.headers.get('x-krtu-build'), null, 'no Krtuworks header goes to the studio');
  await r.studio.request(STUDIO);
  assert.equal(r.narrowFetches.length, 1, 'a 200 keeps the cached token');
});

test('a 401 from the studio server drops the cached token and is not repeated by the SDK (control: the next call gets a new one)', async () => {
  const r = await rig();
  r.server.on('GET', '/api/ping', (call) => {
    r.studioCalls.push(call);
    return r.studioCalls.length === 1 ? { status: 401, json: { error: 'no' } } : { json: { ok: true } };
  });
  const first = await r.studio.request(STUDIO);
  assert.equal(first.status, 401, 'the game sees the answer');
  assert.equal(r.studioCalls.length, 1, 'not sent again by itself');
  const second = await r.studio.request(STUDIO);
  assert.equal(second.status, 200);
  assert.equal(r.narrowFetches.length, 2, 'a new token for the next call');
  assert.notEqual(r.studioCalls[0]!.headers.get('authorization'), r.studioCalls[1]!.headers.get('authorization'));
});

test('an answer that arrives after the player changed is dropped (control: the same player gets it)', async () => {
  for (const switched of [true, false]) {
    const r = await rig();
    r.server.on('GET', '/api/ping', async (call) => {
      r.studioCalls.push(call);
      if (switched) await playerBecomes(r, B);
      return { json: { ok: true } };
    });
    if (switched) await assert.rejects(r.studio.request(STUDIO), (e: unknown) => isKrtuworksError(e, 'context_changed'));
    else assert.equal((await r.studio.request(STUDIO)).status, 200);
    assert.equal(r.studioCalls.length, 1);
  }
});

test("another player's token is never sent: a call for A while B plays goes nowhere, with the cached token too (control: B's own call goes)", async () => {
  const r = await rig();
  await r.studio.token();
  await playerBecomes(r, B);
  for (const warm of [false, true]) {
    if (warm) await r.studio.token();
    await assert.rejects(r.studio.request(STUDIO, { owner: A }), (e: unknown) => isKrtuworksError(e, 'context_changed'));
  }
  assert.equal(r.studioCalls.length, 0, 'nothing reached the studio');
  assert.equal(r.narrowFetches.filter((c) => subjectOf(c.form!.get('subject_token')!) === A).length, 1, "A's token was made once, while A played");
  await r.studio.request(STUDIO, { owner: B });
  assert.equal(narrowOwner(r.studioCalls[0]!.headers.get('authorization')!.replace('Bearer ', '')), B);
});

test('a refused narrow token fetch refreshes the player token once and asks again (control: a 200 refreshes nothing)', async () => {
  for (const expired of [true, false]) {
    const r = await rig({ narrow: (_c, n) => (expired && n === 1 ? { status: 401, json: { error: { code: 'token_expired', message: 'x' } } } : null) });
    const token = await r.studio.token();
    assert.equal(narrowOwner(token), A);
    assert.equal(r.narrowFetches.length, expired ? 2 : 1);
    assert.equal(r.refreshes(), expired ? 1 : 0);
    if (expired) {
      const [first, second] = r.narrowFetches.map((c) => c.form!.get('subject_token'));
      assert.notEqual(first, second, 'the second ask carries the refreshed player token');
    }
  }
});

test('a refusal that no refresh cures is thrown after one refresh, not looped (control: a 503 is not refreshed at all)', async () => {
  const stuck = await rig({ narrow: () => ({ status: 401, json: { error: { code: 'invalid_token', message: 'x' } } }) });
  await assert.rejects(stuck.studio.token(), (e: unknown) => isKrtuworksError(e, 'invalid_token'));
  assert.equal(stuck.narrowFetches.length, 2);
  assert.equal(stuck.refreshes(), 1);
  const down = await rig({ narrow: () => ({ status: 503, json: { error: { code: 'unavailable', message: 'x' } } }) });
  await assert.rejects(down.studio.token(), (e: unknown) => isKrtuworksError(e, 'unavailable'));
  assert.equal(down.narrowFetches.length, 1);
  assert.equal(down.refreshes(), 0);
});

test('a deleted account named by the narrow token fetch is reported to the identity like any call (control: a 409 is not)', async () => {
  const deleted = await rig({ narrow: () => ({ status: 401, json: { error: { code: 'account_deleted', message: 'x' } } }) });
  await assert.rejects(deleted.studio.token(), (e: unknown) => isKrtuworksError(e, 'context_changed'), 'the sign-out is the player changing, as for a /v1 call');
  assert.equal(deleted.identity.player, null, 'signed out');
  const missing = await rig({ narrow: () => ({ status: 409, json: { error: { code: 'server_audience_not_set', message: 'x' } } }) });
  await assert.rejects(missing.studio.token(), (e: unknown) => isKrtuworksError(e, 'server_audience_not_set'));
  assert.equal(missing.identity.player?.subject, A);
});

test('a token made while the player changed is dropped and never cached (control: an undisturbed fetch is cached)', async () => {
  const r = await rig();
  r.server.on('POST', '/v1/server-token', async (call) => {
    r.narrowFetches.push(call);
    await playerBecomes(r, B);
    return { json: { access_token: `narrow:${A}:late`, expires_in: 300 } };
  });
  await assert.rejects(r.studio.token(), (e: unknown) => isKrtuworksError(e, 'context_changed'));
  await playerBecomes(r, A);
  r.server.on('POST', '/v1/server-token', (call) => {
    r.narrowFetches.push(call);
    return { json: { access_token: `narrow:${A}:fresh`, expires_in: 300 } };
  });
  assert.equal(await r.studio.token(), `narrow:${A}:fresh`);
  assert.equal(await r.studio.token(), `narrow:${A}:fresh`);
  assert.equal(r.narrowFetches.length, 2);
});

test('a studio address must be https, or http for this machine only; nothing is asked for before the check (control: both pass)', async () => {
  const r = await rig();
  for (const bad of ['http://game.example/api/ping', 'ftp://game.example/x', 'not a url', 'http://localhost.evil.example/api/ping']) {
    await assert.rejects(r.studio.request(bad), (e: unknown) => isKrtuworksError(e, 'invalid_request'), bad);
  }
  assert.equal(r.narrowFetches.length, 0);
  r.server.on('GET', '/local', () => ({ json: {} }));
  assert.equal((await r.studio.request('http://localhost:8080/local')).status, 200);
  assert.equal((await r.studio.request('https://game.example/api/ping')).status, 200);
  assert.equal((await r.studio.request('http://[::1]:8080/local')).status, 200);
});

test('without a player nothing is sent (signed_out)', async () => {
  const r = await rig();
  await r.identity.markDeleted(A);
  await assert.rejects(r.studio.request(STUDIO), (e: unknown) => isKrtuworksError(e, 'signed_out'));
  assert.equal(r.narrowFetches.length, 0);
});

// ── Device proof ────────────────────────────────────────────────────────────

const verifyProof = (proof: { challenge: string; publicKey: { x: string; y: string; kty: 'EC'; crv: 'P-256' }; signature: string }, challenge = proof.challenge): boolean =>
  createVerify('SHA256')
    .update(`krtuworks-device-proof:${challenge}`)
    .verify({ key: proof.publicKey, format: 'jwk', dsaEncoding: 'ieee-p1363' }, Buffer.from(proof.signature, 'base64url'));

test('a device proof verifies against the exact signing input and the answered public key; the id is the key\'s thumbprint (control: an altered challenge fails)', async () => {
  const r = await rig();
  const proof = await r.studio.deviceProof('abc.DEF_123~-x');
  assert.equal(proof.challenge, 'abc.DEF_123~-x');
  assert.deepEqual(Object.keys(proof.publicKey).sort(), ['crv', 'kty', 'x', 'y']);
  assert.equal(Buffer.from(proof.signature, 'base64url').length, 64, 'raw r||s');
  assert.ok(!proof.signature.includes('='), 'no padding');
  assert.ok(verifyProof(proof));
  assert.ok(!verifyProof(proof, 'abc.DEF_123~-y'), 'control: another challenge does not verify');
  const { createHash } = await import('node:crypto');
  const thumb = createHash('sha256').update(JSON.stringify({ crv: 'P-256', kty: 'EC', x: proof.publicKey.x, y: proof.publicKey.y })).digest('base64url');
  assert.equal(await r.studio.deviceId(), thumb);
  assert.equal((await r.studio.deviceProof('other')).publicKey.x, proof.publicKey.x, 'one key per device');
  assert.equal(r.server.calls.filter((c) => c.path !== '/oidc/token' && c.path !== '/oidc/device-key/challenge').length, 0, 'nothing of the key went to a server');
});

test('a challenge outside the allowed set is refused before the key is made or used (control: an allowed one makes the key)', async () => {
  const r = await rig();
  const bad = ['', 'a b', 'a/b', 'a:b', 'é', 'x'.repeat(201), 'a\nb'];
  for (const challenge of bad) await assert.rejects(r.studio.deviceProof(challenge), (e: unknown) => isKrtuworksError(e, 'invalid_request'), JSON.stringify(challenge));
  await assert.rejects(r.studio.deviceProof(undefined as unknown as string), (e: unknown) => isKrtuworksError(e, 'invalid_request'));
  assert.equal(await r.store.get(DEVICE_KEY), undefined, 'no key was made for a refused challenge');
  assert.ok(verifyProof(await r.studio.deviceProof('x'.repeat(200))));
  assert.ok(await r.store.get(DEVICE_KEY));
});

test('the device key is its own record, not the guest key, and survives sign-out, deletion and a new player (control: the guest key is a different one)', async () => {
  const r = await rig();
  const id = await r.studio.deviceId();
  const guestKey = await r.store.get<{ thumbprint: string }>('krtu:buried.test.web:deviceKey');
  assert.ok(guestKey);
  assert.notEqual(guestKey.thumbprint, id, 'not the guest key');
  assert.ok(await r.store.get(DEVICE_KEY));
  await playerBecomes(r, B);
  assert.equal(await r.studio.deviceId(), id, 'a new player');
  await assert.rejects(r.identity.markMerged(B, A), (e: unknown) => isKrtuworksError(e, 'account_merged'));
  await r.identity.release(B);
  await r.identity.markDeleted(A);
  assert.equal(r.identity.player, null);
  const again = new StudioServer({ opts: resolveOptions({ ...options(r.server), store: r.store }), identity: r.identity, store: r.store, fetchFn: r.server.fetch, clock: new Clock() });
  assert.equal(await again.deviceId(), id, 'a new start of the SDK on the same device reads the same key');
  assert.equal((await r.store.get<{ thumbprint: string }>(DEVICE_KEY))?.thumbprint, id);
});

test('two first calls at once make one key', async () => {
  const r = await rig();
  const ids = await Promise.all([r.studio.deviceId(), r.studio.deviceId(), r.studio.deviceProof('z').then((p) => p.publicKey.x)]);
  assert.equal(ids[0], ids[1]);
  assert.equal((await r.store.keys(DEVICE_KEY)).length, 1);
});

test('the facade gives the running platform\'s licence proof (control: a platform without a licence ticket is refused, nothing is asked of the ticket service)', async () => {
  const seen: string[] = [];
  const ticket = async (identity: string) => {
    seen.push(identity);
    return 'beef';
  };
  const steam = await rig({ platform: 'STEAM', licenceTicket: ticket });
  assert.deepEqual(await steam.studio.licenceProof(), { platform: 'STEAM', proof: { steamTicket: 'beef' } });
  const web = await rig({ platform: 'WEB', licenceTicket: ticket });
  await assert.rejects(web.studio.licenceProof(), (e: unknown) => isKrtuworksError(e, 'licence_proof_unavailable'));
  assert.deepEqual(seen, ['krtuworks-licence']);
});
