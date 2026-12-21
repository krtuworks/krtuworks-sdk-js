import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Krtuworks } from '../src/client.js';
import { FakeServer, guestRoutes, options } from './fakeServer.js';

const SESSION = 'ses_bbbbbbbbbbbbbbbbbbbb';
const IOS_ACCOUNT = 'G:1234567890';

async function setup(sessions: boolean) {
  const server = new FakeServer();
  guestRoutes(server);
  server.on('GET', '/v1/apps/buried/config', () => ({
    json: { appId: 'app_x', environment: 'TEST', platform: 'WEB', version: '1.0', config: {}, switches: [], serverTime: new Date().toISOString() },
    headers: { etag: '"v1"' },
  }));
  server.on('POST', '/v1/events', () => ({ json: { accepted: [], rejected: [], serverTime: new Date().toISOString() } }));
  server.on('POST', '/v1/sessions', () => ({
    status: 201,
    json: { session: { id: SESSION, startedAt: new Date().toISOString() }, heartbeatSeconds: 60, serverTime: new Date().toISOString() },
  }));
  const krtu = await Krtuworks.initialize(options(server, { sessions }));
  await krtu.signInAsGuest({ birthDate: '2000-01-01', acceptedTerms: 'TERMS:v1 PRIVACY:v2' });
  await krtu.ready();
  return { krtu, server };
}

test('platform links are listed with their state and consent; an unknown state is passed on as it came', async () => {
  const { krtu, server } = await setup(false);
  server.on('GET', '/v1/me/platform-links', () => ({
    json: {
      links: [
        { platform: 'IOS', platformAccountId: IOS_ACCOUNT, state: 'PENDING_CONSENT', consent: null, firstVerifiedAt: '2026-12-01T10:00:00Z', lastVerifiedAt: '2026-12-02T10:00:00Z' },
        { platform: 'ANDROID', platformAccountId: 'A:abc', state: 'ACTIVE', consent: 'ALLOWED' },
        { platform: 'STEAM', platformAccountId: '76561198000000000', state: 'ON_HOLD', consent: 'REFUSED' },
      ],
      serverTime: new Date().toISOString(),
    },
  }));
  const [ios, android, steam] = await krtu.platformLinks.list();
  assert.deepEqual(ios, { platform: 'IOS', platformAccountId: IOS_ACCOUNT, state: 'PENDING_CONSENT', consent: null, firstVerifiedAt: '2026-12-01T10:00:00Z', lastVerifiedAt: '2026-12-02T10:00:00Z' });
  assert.equal(android.consent, 'ALLOWED');
  assert.equal(android.firstVerifiedAt, null);
  assert.equal(steam.state, 'ON_HOLD');
  // Reading needs no session.
  assert.equal(server.count('POST', '/v1/sessions'), 0);
  await krtu.shutdown();
});

test('consent and removal name the open session and the platform account; the server refusal reaches the game', async () => {
  const { krtu, server } = await setup(true);
  const bodies: any[] = [];
  let verified = false;
  server.on('POST', '/v1/me/platform-links/consent', (call) => {
    bodies.push(call.json);
    if (!verified) return { status: 403, json: { error: { code: 'platform_account_not_verified', message: 'Not shown by this session.' } } };
    return { json: { platformLink: { platform: 'IOS', platformAccountId: IOS_ACCOUNT, state: 'ACTIVE' } } };
  });
  server.on('POST', '/v1/me/platform-links/remove', (call) => {
    bodies.push(call.json);
    return { json: { removed: true } };
  });
  await assert.rejects(krtu.platformLinks.consent('IOS', IOS_ACCOUNT, true), (err: any) => err.code === 'platform_account_not_verified' && err.status === 403);
  verified = true;
  const link = await krtu.platformLinks.consent('IOS', IOS_ACCOUNT, true);
  assert.equal(link.state, 'ACTIVE');
  assert.equal(await krtu.platformLinks.remove('IOS', IOS_ACCOUNT), true);
  assert.deepEqual(bodies[1], { platform: 'IOS', platformAccountId: IOS_ACCOUNT, allow: true, sessionId: SESSION });
  assert.deepEqual(bodies[2], { platform: 'IOS', platformAccountId: IOS_ACCOUNT, sessionId: SESSION });
  await krtu.shutdown();
});

test('consent, removal and the ads read need an open session: with sessions off nothing is sent (control: the list needs none)', async () => {
  const { krtu, server } = await setup(false);
  server.on('GET', '/v1/me/platform-links', () => ({ json: { links: [], serverTime: new Date().toISOString() } }));
  assert.deepEqual(await krtu.platformLinks.list(), []);
  const sessionNotOpen = (err: any) => err.code === 'session_not_open';
  await assert.rejects(krtu.platformLinks.consent('ANDROID', 'A:abc', false), sessionNotOpen);
  await assert.rejects(krtu.platformLinks.remove('ANDROID', 'A:abc'), sessionNotOpen);
  await assert.rejects(krtu.ads.status(), sessionNotOpen);
  await assert.rejects(krtu.ads.ticket('adt_a'), sessionNotOpen);
  assert.equal(server.calls.filter((c) => c.path.startsWith('/v1/me/platform-links/') || c.path === '/v1/me/ads').length, 0);
  await krtu.shutdown();
});

test('the ads status is read for the open session and carries what exempts the player', async () => {
  const { krtu, server } = await setup(true);
  server.on('GET', '/v1/me/ads', () => ({
    json: { enabled: true, platformEligible: false, adMode: 'NON_PERSONALIZED', exempt: { adFree: true, seasonPass: false }, placements: [], offers: [], serverTime: '2026-12-06T10:00:00Z' },
  }));
  const status = await krtu.ads.status();
  assert.deepEqual(status, { enabled: true, platformEligible: false, adMode: 'NON_PERSONALIZED', exempt: { adFree: true, seasonPass: false }, placements: [], offers: [], serverTime: '2026-12-06T10:00:00Z' });
  assert.equal(server.calls.find((c) => c.path === '/v1/me/ads')?.query.get('sessionId'), SESSION);
  await krtu.shutdown();
});

test('a browser reports no ad capability: the status read sends an empty report and the new placement fields are parsed (control: a placement without them reads null and false)', async () => {
  const { krtu, server } = await setup(true);
  server.on('GET', '/v1/me/ads', () => ({
    json: {
      enabled: true, platformEligible: true, adMode: 'STANDARD', exempt: { adFree: false, seasonPass: false }, offers: [], serverTime: '',
      placements: [
        { placement: 'strip', type: 'BANNER', format: 'BANNER', network: 'ADMOB', unit: 'ca-app-pub-1234567890123456/1234567890', unsupported: true, available: false },
        { placement: 'open', type: 'APP_OPEN', network: 'ADMOB', unit: null, intervalHours: 4, available: false },
        { placement: 'old', type: 'FULLSCREEN', available: true },
      ],
    },
  }));
  assert.deepEqual(krtu.ads.capabilities(), { platform: 'web', networks: [] });
  const status = await krtu.ads.status();
  assert.equal(server.calls.find((c) => c.path === '/v1/me/ads')?.query.get('capabilities'), '');
  const [strip, open, old] = status.placements;
  assert.deepEqual([strip.network, strip.unit, strip.unsupported, strip.intervalHours], ['ADMOB', 'ca-app-pub-1234567890123456/1234567890', true, null]);
  assert.deepEqual([open.type, open.intervalHours, open.unsupported, open.unit], ['APP_OPEN', 4, false, null]);
  assert.deepEqual([old.network, old.unit, old.unsupported, old.intervalHours], ['', null, false, null]);
  await krtu.shutdown();
});

test('the calls that show an ad throw platform_not_supported in a browser and send nothing, the new formats included', async () => {
  const { krtu, server } = await setup(true);
  const unsupported = (err: any) => err.code === 'platform_not_supported' && err.status === 422;
  await assert.rejects(krtu.ads.moment('p', 'm'), unsupported);
  await assert.rejects(krtu.ads.appOpen('open'), unsupported);
  await assert.rejects(krtu.ads.showBanner('strip'), unsupported);
  await assert.rejects(krtu.ads.showRewarded('p'), unsupported);
  assert.equal(server.calls.filter((c) => c.path.startsWith('/v1/me/ads')).length, 0);
  await krtu.shutdown();
});

test('a ticket is read for the open session and parsed (control: an unknown state is passed on; a missing ticket is ticket_not_found; nothing is sent with ads off)', async () => {
  const { krtu, server } = await setup(true);
  server.onPrefix('GET', '/v1/me/ads/rewarded/', (call) => {
    if (call.path.endsWith('/adt_x')) return { json: { ticket: { ticketId: 'adt_x', placement: 'p', kind: 'FIXED', state: 'SOMETHING_NEW', reward: {}, startBy: '' } } };
    if (!call.path.endsWith('/adt_aaaaaaaaaaaaaaaaaaaa')) return { status: 404, json: { error: { code: 'ticket_not_found', message: 'x' } } };
    return {
      json: { ticket: { ticketId: 'adt_aaaaaaaaaaaaaaaaaaaa', placement: 'double', kind: 'BOOST', state: 'PAID', reward: { currency: 'coin', amount: 50 }, ref: 'match:m1:seat:2', startBy: '2030-01-01T00:00:00Z', paidAt: '2030-01-01T00:00:10Z' } },
    };
  });
  const ticket = await krtu.ads.ticket('adt_aaaaaaaaaaaaaaaaaaaa');
  assert.deepEqual(ticket, {
    ticketId: 'adt_aaaaaaaaaaaaaaaaaaaa', placement: 'double', kind: 'BOOST', state: 'PAID', reward: { currency: 'coin', amount: 50, item: null, qty: 0 },
    ref: 'match:m1:seat:2', startBy: '2030-01-01T00:00:00Z', paidAt: '2030-01-01T00:00:10Z',
  });
  assert.equal(server.calls.find((c) => c.path === '/v1/me/ads/rewarded/adt_aaaaaaaaaaaaaaaaaaaa')?.query.get('sessionId'), SESSION);
  await assert.rejects(krtu.ads.ticket('adt_missing'), (err: any) => err.code === 'ticket_not_found' && err.status === 404);
  const unknown = await krtu.ads.ticket('adt_x');
  assert.equal(unknown.state, 'SOMETHING_NEW');
  assert.equal(unknown.ref, null);
  assert.equal(unknown.paidAt, null);
  await krtu.shutdown();
});

test('the ads mode is passed on as the server named it; a missing or unknown mode is OFF (control: STANDARD stays STANDARD)', async () => {
  const { krtu, server } = await setup(true);
  let mode: unknown = 'STANDARD';
  server.on('GET', '/v1/me/ads', () => ({ json: { enabled: true, platformEligible: true, adMode: mode, exempt: { adFree: false, seasonPass: false }, serverTime: '' } }));
  assert.equal((await krtu.ads.status()).adMode, 'STANDARD');
  mode = 'NON_PERSONALIZED';
  assert.equal((await krtu.ads.status()).adMode, 'NON_PERSONALIZED');
  mode = 'OFF';
  assert.equal((await krtu.ads.status()).adMode, 'OFF');
  mode = 'PERSONALIZED_PLUS';
  assert.equal((await krtu.ads.status()).adMode, 'OFF');
  mode = undefined;
  assert.equal((await krtu.ads.status()).adMode, 'OFF');
  await krtu.shutdown();
});

test('with the ads module off the status read sends nothing and says module_disabled (control: on, it reads)', async () => {
  const { krtu, server } = await setup(true);
  server.on('GET', '/v1/me/ads', () => ({ json: { enabled: true, platformEligible: true, exempt: { adFree: false, seasonPass: false }, serverTime: new Date().toISOString() } }));
  assert.equal((await krtu.ads.status()).enabled, true);
  const off = await setup(true);
  off.server.on('GET', '/v1/apps/buried/config', () => ({
    json: { appId: 'app_x', environment: 'TEST', platform: 'WEB', version: '2.0', config: { modules: { ads: false } }, switches: [], serverTime: new Date().toISOString() },
    headers: { etag: '"v2"' },
  }));
  await off.krtu.refreshConfig();
  await assert.rejects(off.krtu.ads.status(), (err: any) => err.code === 'module_disabled' && err.status === 403);
  assert.equal(off.server.calls.filter((c) => c.path === '/v1/me/ads').length, 0);
  await krtu.shutdown();
  await off.krtu.shutdown();
});

test('the web package has no ad claim, match read, proof submission or restore (they belong to a mobile session)', async () => {
  const { krtu } = await setup(false);
  const ads = krtu.ads as unknown as Record<string, unknown>;
  for (const name of ['getMatch', 'runFullscreen', 'claimRewarded', 'waitForBonus', 'match']) assert.equal(ads[name], undefined, name);
  const economy = krtu.economy as unknown as Record<string, unknown>;
  for (const name of ['sendProof', 'submitStoreProof', 'restoreStorePurchases', 'beginStoreRefundRequest']) assert.equal(economy[name], undefined, name);
  await krtu.shutdown();
});

test('the ads status lists each placement with its reward and the open boost offers (control: a placement without a reward has none)', async () => {
  const { krtu, server } = await setup(true);
  server.on('GET', '/v1/me/ads', () => ({
    json: {
      enabled: true,
      platformEligible: true,
      adMode: 'STANDARD',
      exempt: { adFree: false, seasonPass: false },
      placements: [
        { placement: 'level-complete', type: 'FULLSCREEN', available: true },
        { placement: 'extra-life', type: 'REWARDED', network: '', unit: null, intervalHours: null, unsupported: false, available: true, rewardKind: 'FIXED', reward: { currency: 'coin', amount: 50 }, remainingToday: 2 },
        { placement: 'crate', type: 'REWARDED', available: false, rewardKind: 'FIXED', reward: { item: 'key', qty: 1 } },
        { placement: 'double', type: 'REWARDED', available: true, rewardKind: 'BOOST' },
      ],
      offers: [{ ticketId: 'adt_aaaaaaaaaaaaaaaaaaaa', ref: 'match:m1:seat:2', placement: 'double', kind: 'BOOST', reward: { currency: 'coin', amount: 20 }, startBy: '2026-12-07T10:00:00Z' }, { ticketId: 'adt_bbbbbbbbbbbbbbbbbbbb', placement: 'double', kind: 'BOOST', reward: { currency: 'coin', amount: 20 }, startBy: '2026-12-07T10:00:00Z' }],
      serverTime: '2026-12-07T09:00:00Z',
    },
  }));
  const status = await krtu.ads.status();
  assert.deepEqual(status.placements[0], { placement: 'level-complete', type: 'FULLSCREEN', network: '', unit: null, intervalHours: null, unsupported: false, available: true, rewardKind: null, reward: null, remainingToday: null });
  assert.deepEqual(status.placements[1], { placement: 'extra-life', type: 'REWARDED', network: '', unit: null, intervalHours: null, unsupported: false, available: true, rewardKind: 'FIXED', reward: { currency: 'coin', amount: 50, item: null, qty: 0 }, remainingToday: 2 });
  assert.deepEqual(status.placements[2].reward, { currency: null, amount: 0, item: 'key', qty: 1 });
  assert.equal(status.placements[2].available, false);
  assert.equal(status.placements[3].rewardKind, 'BOOST');
  assert.deepEqual(status.offers, [{ ticketId: 'adt_aaaaaaaaaaaaaaaaaaaa', ref: 'match:m1:seat:2', placement: 'double', kind: 'BOOST', reward: { currency: 'coin', amount: 20, item: null, qty: 0 }, startBy: '2026-12-07T10:00:00Z' },
    { ticketId: 'adt_bbbbbbbbbbbbbbbbbbbb', ref: '', placement: 'double', kind: 'BOOST', reward: { currency: 'coin', amount: 20, item: null, qty: 0 }, startBy: '2026-12-07T10:00:00Z' }]);
  await krtu.shutdown();
});

test('a browser shows no ad: moment, showRewarded and showBoost throw platform_not_supported and send nothing (control: the status read works)', async () => {
  const { krtu, server } = await setup(true);
  server.on('GET', '/v1/me/ads', () => ({ json: { enabled: true, platformEligible: true, exempt: {}, placements: [], offers: [], serverTime: '' } }));
  assert.equal((await krtu.ads.status()).enabled, true);
  const before = server.calls.length;
  const unsupported = (err: any) => err.code === 'platform_not_supported' && err.status === 422;
  await assert.rejects(krtu.ads.moment('level-complete', 'level-4'), unsupported);
  await assert.rejects(krtu.ads.showRewarded('extra-life'), unsupported);
  await assert.rejects(krtu.ads.showBoost('adt_aaaaaaaaaaaaaaaaaaaa'), unsupported);
  assert.equal(server.calls.length, before);
  await krtu.shutdown();
});
