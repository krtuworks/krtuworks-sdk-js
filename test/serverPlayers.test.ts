import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { createServerPlayers, verifyPlayerToken, type VerifyPlayerTokenOptions } from '../src/server/index.js';
import { isKrtuworksError } from '../src/errors.js';

const AUD = 'https://game.example';
const ISS = 'https://id.krtuworks.com/oidc';
let urlSeq = 0;

interface Signer {
  kid: string;
  key: KeyObject;
  jwk: Record<string, unknown>;
}

function signer(kid: string): Signer {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return { kid, key: privateKey, jwk: { ...publicKey.export({ format: 'jwk' }), kid, use: 'sig', alg: 'ES256' } };
}

const part = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString('base64url');

function mint(by: Signer, claims: Record<string, unknown> = {}, header: Record<string, unknown> = {}): string {
  const now = Math.floor(Date.now() / 1000);
  const body = { iss: ISS, aud: AUD, sub: 'pw_a', gid: 'gr_1', app: 'buried', env: 'TEST', azp: 'buried.test.web', iat: now, exp: now + 300, jti: 'j', preferred_username: 'Ada', picture: 'https://img.example/a.png', ...claims };
  const head = `${part({ alg: 'ES256', kid: by.kid, typ: 'krtu-server+jwt', ...header })}.${part(body)}`;
  return `${head}.${sign('sha256', Buffer.from(head), { key: by.key, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
}

/** A key set at its own address (the verifier keeps one cache per address), and the fetch that serves it. */
function keySet(...signers: Signer[]) {
  urlSeq += 1;
  const jwksUrl = `https://id.test-${urlSeq}.example/oidc/jwks`;
  const state = { reads: 0, signers };
  const fetchFn: typeof fetch = async (input) => {
    assert.equal(String(input), jwksUrl);
    state.reads += 1;
    return new Response(JSON.stringify({ keys: state.signers.map((s) => s.jwk) }), { headers: { 'content-type': 'application/json' } });
  };
  const options = (extra: Partial<VerifyPlayerTokenOptions> = {}): VerifyPlayerTokenOptions => ({ audience: AUD, slug: 'buried', environment: 'TEST', jwksUrl, fetch: fetchFn, ...extra });
  return { state, options };
}

const refusedFor = (reason: string) => (e: unknown) => isKrtuworksError(e, 'invalid_player_token') && e.details.reason === reason;

test('the right token passes and gives the player; a guest has no name or picture (control for every refusal below)', async () => {
  const k = signer('k1');
  const { options } = keySet(k);
  assert.deepEqual(await verifyPlayerToken(mint(k), options()), { subject: 'pw_a', grantId: 'gr_1', username: 'Ada', picture: 'https://img.example/a.png' });
  assert.deepEqual(await verifyPlayerToken(mint(k, { preferred_username: undefined, picture: undefined }), options()), { subject: 'pw_a', grantId: 'gr_1', username: null, picture: null });
  assert.equal((await verifyPlayerToken(mint(k, { aud: ['https://other.example', AUD] }), options())).subject, 'pw_a', 'an audience list that holds ours');
});

test('a token for another audience, app or environment, from another issuer, or expired is refused (each with the right one passing in the control above)', async () => {
  const k = signer('k1');
  const { options } = keySet(k);
  const now = Math.floor(Date.now() / 1000);
  await assert.rejects(verifyPlayerToken(mint(k, { aud: 'https://other.example' }), options()), refusedFor('wrong_audience'));
  await assert.rejects(verifyPlayerToken(mint(k, { aud: 'devapi' }), options()), refusedFor('wrong_audience'));
  await assert.rejects(verifyPlayerToken(mint(k, { app: 'other' }), options()), refusedFor('wrong_app'));
  await assert.rejects(verifyPlayerToken(mint(k, { env: 'LIVE' }), options()), refusedFor('wrong_environment'));
  await assert.rejects(verifyPlayerToken(mint(k, { iss: 'https://evil.example/oidc' }), options()), refusedFor('wrong_issuer'));
  await assert.rejects(verifyPlayerToken(mint(k, { exp: now - 60 }), options()), refusedFor('expired'));
  await assert.rejects(verifyPlayerToken(mint(k, { exp: undefined }), options()), refusedFor('expired'));
  await assert.rejects(verifyPlayerToken(mint(k, { gid: undefined }), options()), refusedFor('malformed'));
  assert.equal((await verifyPlayerToken(mint(k, { exp: now - 3 }), options())).subject, 'pw_a', 'control: 3 s past the end is inside the 5 s of clock skew');
  await assert.rejects(verifyPlayerToken(mint(k, { exp: now - 8 }), options()), refusedFor('expired'));
  assert.equal((await verifyPlayerToken(mint(k, { iss: 'https://sandbox.example/oidc' }), options({ issuer: 'https://sandbox.example/oidc' }))).subject, 'pw_a', 'control: a named issuer');
});

test('an access token (typ at+jwt), another algorithm, a missing key id and a broken token are refused (control: the studio token passes)', async () => {
  const k = signer('k1');
  const { options } = keySet(k);
  await assert.rejects(verifyPlayerToken(mint(k, {}, { typ: 'at+jwt' }), options()), refusedFor('wrong_type'));
  await assert.rejects(verifyPlayerToken(mint(k, {}, { alg: 'none' }), options()), refusedFor('wrong_algorithm'));
  await assert.rejects(verifyPlayerToken(mint(k, {}, { alg: 'HS256' }), options()), refusedFor('wrong_algorithm'));
  await assert.rejects(verifyPlayerToken(mint(k, {}, { kid: undefined }), options()), refusedFor('malformed'));
  for (const junk of ['', 'a.b', 'a.b.c', 'x.y.z.w']) await assert.rejects(verifyPlayerToken(junk, options()), refusedFor('malformed'), junk);
  assert.equal((await verifyPlayerToken(mint(k), options())).subject, 'pw_a');
});

test('a token signed by a key the set does not hold, or altered after signing, is refused (control: the set\'s key passes)', async () => {
  const known = signer('k1');
  const stranger = signer('k1');
  const { options } = keySet(known);
  await assert.rejects(verifyPlayerToken(mint(stranger), options()), refusedFor('bad_signature'), 'same key id, another key');
  await assert.rejects(verifyPlayerToken(mint(signer('k9')), options()), refusedFor('unknown_key'));
  const good = mint(known);
  const [h, , s] = good.split('.');
  const forged = `${h}.${part({ iss: ISS, aud: AUD, sub: 'pw_victim', gid: 'gr_1', app: 'buried', env: 'TEST', exp: Math.floor(Date.now() / 1000) + 300 })}.${s}`;
  await assert.rejects(verifyPlayerToken(forged, options()), refusedFor('bad_signature'));
  assert.equal((await verifyPlayerToken(good, options())).subject, 'pw_a');
});

test('the key set is read once and kept; an unknown key id makes a new read at most every 30 s (control: a key that joined the set is found by that read)', async () => {
  const k1 = signer('k1');
  const k2 = signer('k2');
  const { options, state } = keySet(k1);
  await verifyPlayerToken(mint(k1), options());
  await verifyPlayerToken(mint(k1), options());
  assert.equal(state.reads, 1, 'kept');
  // Rotation: k2 joins the set. The first unknown id this process sees after a read within 30 s does not fetch...
  state.signers = [k1, k2];
  await assert.rejects(verifyPlayerToken(mint(k2), options()), refusedFor('unknown_key'));
  await assert.rejects(verifyPlayerToken(mint(k2), options()), refusedFor('unknown_key'));
  assert.equal(state.reads, 1, 'a forged or new id inside 30 s of the last read costs no fetch');
  // ...while a set never read yet is read by the first unknown id, and finds the key.
  const fresh = keySet(k1, k2);
  assert.equal((await verifyPlayerToken(mint(k2), fresh.options())).subject, 'pw_a');
  assert.equal(fresh.state.reads, 1);
});

test('an unreachable key set is an error of its own, not a verdict on the token', async () => {
  const k = signer('k1');
  const options = keySet(k).options({ fetch: async () => new Response('x', { status: 503 }) });
  await assert.rejects(verifyPlayerToken(mint(k), { ...options, jwksUrl: 'https://id.down.example/oidc/jwks' }), (e: unknown) => isKrtuworksError(e, 'jwks_unavailable'));
});

// ── players.standing / players.licence ─────────────────────────────────────

function stand(routes: (url: URL, init: RequestInit | undefined, body: any) => { status: number; json: unknown } | null) {
  const calls: Array<{ method: string; url: URL; auth: string | null; body: any }> = [];
  let tokens = 0;
  const fetchFn: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers as HeadersInit);
    const raw = init?.body;
    const body = typeof raw === 'string' ? (raw.startsWith('{') ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw))) : raw instanceof URLSearchParams ? Object.fromEntries(raw) : null;
    const answer = (status: number, json: unknown) => new Response(JSON.stringify(json), { status, headers: { 'content-type': 'application/json' } });
    if (url.pathname === '/oidc/token') {
      tokens += 1;
      return answer(200, { access_token: `tok_${tokens}`, expires_in: 600 });
    }
    calls.push({ method: init?.method ?? 'GET', url, auth: headers.get('authorization'), body });
    const reply = routes(url, init, body);
    return reply ? answer(reply.status, reply.json) : answer(404, { error: { code: 'not_found', message: 'x' } });
  };
  const players = createServerPlayers({ slug: 'buried', credential: { clientId: 'srv', clientSecret: 'secret' }, fetch: fetchFn });
  return { players, calls, tokens: () => tokens };
}

test('standing sends the grant with the server token and reads the answer (control: a sanction and a revoked grant come through)', async () => {
  const live = stand(() => ({ status: 200, json: { grant: 'live', accountType: 'REGISTERED', sanction: null, testPlayer: false } }));
  assert.deepEqual(await live.players.standing('pw_a', 'gr 1'), { grant: 'live', accountType: 'REGISTERED', sanction: null, testPlayer: false });
  assert.equal(live.calls[0]!.url.pathname, '/v1/apps/buried/players/pw_a/standing');
  assert.equal(live.calls[0]!.url.searchParams.get('grant'), 'gr 1');
  assert.equal(live.calls[0]!.auth, 'Bearer tok_1');
  const banned = stand(() => ({ status: 200, json: { grant: 'revoked', accountType: 'GUEST', sanction: { reason: 'cheating', endsAt: null }, testPlayer: true } }));
  assert.deepEqual(await banned.players.standing('pw_a', 'g'), { grant: 'revoked', accountType: 'GUEST', sanction: { reason: 'cheating', endsAt: null }, testPlayer: true });
});

test('standing reports an unknown player by its code, and refuses an answer that is not the contract (control: the contract answer passes above)', async () => {
  const none = stand(() => ({ status: 404, json: { error: { code: 'player_not_found', message: 'x' } } }));
  await assert.rejects(none.players.standing('pw_zz', 'g'), (e: unknown) => isKrtuworksError(e, 'player_not_found') && (e as { status: number }).status === 404);
  const odd = stand(() => ({ status: 200, json: { grant: 'maybe' } }));
  await assert.rejects(odd.players.standing('pw_a', 'g'), (e: unknown) => isKrtuworksError(e, 'invalid_response'));
});

test('standing without the test-player mark is not the contract (control: with it the answer passes above)', async () => {
  const old = stand(() => ({ status: 200, json: { grant: 'live', accountType: 'GUEST', sanction: null } }));
  await assert.rejects(old.players.standing('pw_a', 'g'), (e: unknown) => isKrtuworksError(e, 'invalid_response'));
});

test('standings posts the subjects once with the server token and gives each answer in order (control: a player found, one not found)', async () => {
  const s = stand((url, _init, body) => (url.pathname === '/v1/apps/buried/players/standings'
    ? { status: 200, json: { players: [
      { subject: body.subjects[0], found: true, accountType: 'REGISTERED', sanction: { reason: 'cheating', endsAt: '2026-12-31T00:00:00.000Z' }, testPlayer: true },
      { subject: body.subjects[1], found: false },
    ] } }
    : null));
  assert.deepEqual(await s.players.standings(['pw_a', 'pw_b']), [
    { subject: 'pw_a', found: true, accountType: 'REGISTERED', sanction: { reason: 'cheating', endsAt: '2026-12-31T00:00:00.000Z' }, testPlayer: true },
    { subject: 'pw_b', found: false },
  ]);
  assert.equal(s.calls.length, 1);
  assert.equal(s.calls[0]!.method, 'POST');
  assert.deepEqual(s.calls[0]!.body, { subjects: ['pw_a', 'pw_b'] });
  assert.equal(s.calls[0]!.auth, 'Bearer tok_1');
});

test('standings refuses an empty or broken list before any call, an answer out of order or short, and passes the server\'s refusal on (control: the answer above)', async () => {
  const s = stand(() => ({ status: 200, json: { players: [] } }));
  await assert.rejects(s.players.standings([]), TypeError);
  await assert.rejects(s.players.standings(['pw_a', '']), TypeError);
  assert.equal(s.calls.length, 0);
  await assert.rejects(s.players.standings(['pw_a']), (e: unknown) => isKrtuworksError(e, 'invalid_response'));
  const swapped = stand(() => ({ status: 200, json: { players: [{ subject: 'pw_b', found: false }, { subject: 'pw_a', found: false }] } }));
  await assert.rejects(swapped.players.standings(['pw_a', 'pw_b']), (e: unknown) => isKrtuworksError(e, 'invalid_response'));
  const noMark = stand(() => ({ status: 200, json: { players: [{ subject: 'pw_a', found: true, accountType: 'GUEST', sanction: null }] } }));
  await assert.rejects(noMark.players.standings(['pw_a']), (e: unknown) => isKrtuworksError(e, 'invalid_response'));
  const tooMany = stand(() => ({ status: 400, json: { error: { code: 'invalid_request', message: 'subjects is a list of 1-100 player subjects' } } }));
  await assert.rejects(tooMany.players.standings(['pw_a']), (e: unknown) => isKrtuworksError(e, 'invalid_request') && (e as { status: number }).status === 400);
});

test('a 401 is asked once more with a new server token, and no more (control: a 200 asks for one token)', async () => {
  let n = 0;
  const flaky = stand(() => (n++ === 0 ? { status: 401, json: { error: { code: 'invalid_token', message: 'x' } } } : { status: 200, json: { grant: 'live', accountType: 'GUEST', sanction: null, testPlayer: false } }));
  await flaky.players.standing('pw_a', 'g');
  assert.deepEqual(flaky.calls.map((c) => c.auth), ['Bearer tok_1', 'Bearer tok_2']);
  const stuck = stand(() => ({ status: 401, json: { error: { code: 'invalid_token', message: 'x' } } }));
  await assert.rejects(stuck.players.standing('pw_a', 'g'), (e: unknown) => isKrtuworksError(e, 'invalid_token'));
  assert.equal(stuck.calls.length, 2);
  const fine = stand(() => ({ status: 200, json: { grant: 'live', accountType: 'GUEST', sanction: null, testPlayer: false } }));
  await fine.players.standing('pw_a', 'g');
  assert.equal(fine.tokens(), 1);
});

test('licence posts the platform and the proof the player\'s game sent, and gives the verdict with its reason (control: licensed has none; refusals carry the server code)', async () => {
  const proof = { steamTicket: 'ab01' };
  const owned = stand(() => ({ status: 200, json: { platform: 'STEAM', licensed: true, reason: null, proof: 'LICENCE' } }));
  assert.deepEqual(await owned.players.licence('pw_a', { platform: 'STEAM', proof }), { platform: 'STEAM', licensed: true, reason: null, proof: 'LICENCE' });
  assert.equal(owned.calls[0]!.method, 'POST');
  assert.equal(owned.calls[0]!.url.pathname, '/v1/apps/buried/players/pw_a/licence');
  assert.deepEqual(owned.calls[0]!.body, { platform: 'STEAM', proof });
  const shared = stand(() => ({ status: 200, json: { platform: 'STEAM', licensed: false, reason: 'family_shared', proof: 'LICENCE' } }));
  assert.deepEqual(await shared.players.licence('pw_a', { platform: 'STEAM', proof }), { platform: 'STEAM', licensed: false, reason: 'family_shared', proof: 'LICENCE' });
  const device = stand(() => ({ status: 200, json: { platform: 'ANDROID', licensed: false, reason: 'device_not_genuine', proof: 'DEVICE' } }));
  assert.deepEqual(await device.players.licence('pw_a', { platform: 'ANDROID', proof: { challenge: 'c', integrityToken: 't' } }), { platform: 'ANDROID', licensed: false, reason: 'device_not_genuine', proof: 'DEVICE' });
  const unnamed = stand(() => ({ status: 200, json: { platform: 'STEAM', licensed: true, reason: null } }));
  await assert.rejects(unnamed.players.licence('pw_a', { platform: 'STEAM', proof }), (e: unknown) => isKrtuworksError(e, 'invalid_response'), 'an answer that does not say what proved it');
  for (const [status, code] of [[400, 'platform_not_provable'], [422, 'licence_proof_refused'], [503, 'platform_unavailable']] as const) {
    const refused = stand(() => ({ status, json: { error: { code, message: 'x' } } }));
    await assert.rejects(refused.players.licence('pw_a', { platform: 'STEAM', proof }), (e: unknown) => isKrtuworksError(e, code), code);
  }
});

test('a subject is one path segment and a slug is a slug; the server credential is required (control: a plain subject goes through)', async () => {
  const s = stand(() => ({ status: 200, json: { grant: 'live', accountType: 'GUEST', sanction: null, testPlayer: false } }));
  await s.players.standing('pw_a/../x', 'g');
  assert.equal(s.calls[0]!.url.pathname, '/v1/apps/buried/players/pw_a%2F..%2Fx/standing');
  await assert.rejects(s.players.standing('', 'g'), TypeError);
  assert.throws(() => createServerPlayers({ slug: 'Bad Slug', credential: { clientId: 'a', clientSecret: 'b' } }), TypeError);
  const env = process.env;
  const saved = { id: env.KRTU_SERVER_CLIENT_ID, secret: env.KRTU_SERVER_CLIENT_SECRET };
  delete env.KRTU_SERVER_CLIENT_ID;
  delete env.KRTU_SERVER_CLIENT_SECRET;
  try {
    assert.throws(() => createServerPlayers({ slug: 'buried' }), /no server credential/);
  } finally {
    if (saved.id !== undefined) env.KRTU_SERVER_CLIENT_ID = saved.id;
    if (saved.secret !== undefined) env.KRTU_SERVER_CLIENT_SECRET = saved.secret;
  }
});
