import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Krtuworks } from '../src/client.js';
import { isKrtuworksError } from '../src/errors.js';
import { memoryStore } from '../src/store.js';
import { FakeServer, fakeJwt, guestRoutes, options, tokenAnswer } from './fakeServer.js';

function configRoute(server: FakeServer, config: Record<string, unknown>, switches: unknown[] = [], startVersion = 1) {
  let version = startVersion;
  server.on('GET', '/v1/apps/buried/config', (call) => {
    const etag = `"v${version}"`;
    if (call.headers.get('if-none-match') === etag) return { status: 304 };
    return { json: { appId: 'app_x', environment: 'TEST', platform: 'WEB', version: `${version}.0`, config, switches, serverTime: new Date().toISOString() }, headers: { etag } };
  });
  return { bump: () => (version += 1) };
}

function acceptEvents(server: FakeServer, into: any[]) {
  server.on('POST', '/v1/events', (call) => {
    const body = JSON.parse(new TextDecoder().decode(call.raw));
    into.push(...body.events);
    return { json: { batchId: body.batchId, accepted: body.events.map((e: { id: string }) => e.id), duplicate: [], rejected: [], retry: [], telemetry: true } };
  });
  server.on('GET', '/v1/me/telemetry-opt-out', () => ({ json: { optedOut: false, updatedAt: null } }));
}

test('a module the owner switched off makes no event (control: an event of a module that is on is kept)', async () => {
  const server = new FakeServer();
  guestRoutes(server);
  configRoute(server, { modules: { economy: false } });
  const sent: any[] = [];
  acceptEvents(server, sent);
  const krtu = await Krtuworks.initialize(options(server));
  await krtu.refreshConfig();
  await krtu.signInAsGuest({ birthDate: '2000-01-01', acceptedTerms: 'TERMS:v1 PRIVACY:v2' });
  await krtu.ready();
  assert.equal(krtu.track('economy', { direction: 'earn', currency: 'gold', amount: 5 }), false);
  assert.equal(krtu.track('screen_view', { screen: 'shop' }), true);
  await krtu.flush();
  assert.deepEqual(sent.map((e) => e.type), ['screen_view']);
  await krtu.shutdown();
});

test("an app that is not a game keeps no levels or deaths and has no game modules (control: a config without a type is a game's and keeps them)", async () => {
  for (const type of ['MOBILE_APP', undefined] as const) {
    const server = new FakeServer();
    guestRoutes(server);
    configRoute(server, {});
    const sent: any[] = [];
    acceptEvents(server, sent);
    const base = options(server);
    const krtu = await Krtuworks.initialize({ ...base, config: { ...base.config, ...(type ? { type } : {}) } });
    await krtu.refreshConfig();
    await krtu.signInAsGuest({ birthDate: '2000-01-01', acceptedTerms: 'TERMS:v1 PRIVACY:v2' });
    await krtu.ready();
    await krtu.level.start({ level: '1-1' });
    const died = krtu.death('spikes');
    krtu.level.complete(10);
    krtu.track('screen_view', { screen: 'home' });
    await krtu.flush();
    const game = type === undefined;
    assert.equal(krtu.appType, type ?? 'GAME');
    assert.equal(died, game);
    assert.equal(krtu.modules().progression, game);
    assert.equal(krtu.modules().combat, game);
    assert.equal(krtu.modules().ui, true, 'the other modules stay on');
    assert.deepEqual(sent.map((e) => e.type), game ? ['progression', 'death', 'progression', 'screen_view'] : ['screen_view']);
    await krtu.shutdown();
  }
});

test('modules() reports every server module, leaderboards included, and honours its switch (control: a module never switched stays on)', async () => {
  const server = new FakeServer();
  guestRoutes(server);
  configRoute(server, { modules: { leaderboards: false } });
  const krtu = await Krtuworks.initialize(options(server));
  await krtu.refreshConfig();
  const modules = krtu.modules();
  assert.ok('leaderboards' in modules);
  assert.equal(modules.leaderboards, false);
  assert.equal(modules.presence, true);
  await krtu.shutdown();
});

test("the owner's TELEMETRY switch on this build stops events; another build's switch does not", async () => {
  const server = new FakeServer();
  guestRoutes(server);
  configRoute(server, {}, [{ build: '9.9.9', mode: 'TELEMETRY', message: 'x' }]);
  const krtu = await Krtuworks.initialize(options(server));
  await krtu.refreshConfig();
  assert.equal(krtu.track('button', { name: 'a' }), true, 'another build is switched off, not this one');
  configRoute(server, {}, [{ build: '1.0.0', mode: 'ALL', message: 'This build is off' }], 2);
  await krtu.refreshConfig();
  assert.equal(krtu.track('button', { name: 'b' }), false);
  assert.deepEqual(krtu.gate().switchedOff, { build: '1.0.0', mode: 'ALL', message: 'This build is off' });
  await krtu.shutdown();
});

test('remote config is revalidated with its ETag; maintenance and minimum version gate the build', async () => {
  const server = new FakeServer();
  configRoute(server, { maintenance: { enabled: true, message: 'Back soon' }, minVersion: '1.2', speed: 3 });
  const krtu = await Krtuworks.initialize(options(server, { build: '1.1.9+40' }));
  await krtu.refreshConfig();
  await krtu.refreshConfig();
  const asks = server.calls.filter((c) => c.path === '/v1/apps/buried/config');
  assert.equal(asks[asks.length - 1]!.headers.get('if-none-match'), '"v1"');
  assert.deepEqual(krtu.gate(), { maintenance: { enabled: true, message: 'Back soon' }, updateRequired: true, switchedOff: null });
  assert.equal(krtu.value('speed'), 3);
  assert.equal(krtu.value('missing', 'fallback'), 'fallback');
  await krtu.shutdown();
  const newer = await Krtuworks.initialize(options(server, { build: '1.2.0' }));
  await newer.refreshConfig();
  assert.equal(newer.gate().updateRequired, false, 'control: a build at the minimum plays');
  await newer.shutdown();
});

test('a player who turned statistics off makes no events; progress still goes', async () => {
  const server = new FakeServer();
  guestRoutes(server);
  configRoute(server, {});
  const sent: any[] = [];
  acceptEvents(server, sent);
  server.on('GET', '/v1/me/telemetry-opt-out', () => ({ json: { optedOut: true, updatedAt: new Date().toISOString() } }));
  const ops: any[] = [];
  server.on('POST', '/v1/me/progress', (call) => {
    ops.push(...call.json.ops);
    return { json: { results: call.json.ops.map((o: any) => ({ opId: o.opId, status: 'applied', type: o.type, key: o.key, value: o.value })) } };
  });
  const krtu = await Krtuworks.initialize(options(server));
  await krtu.signInAsGuest({ birthDate: '2000-01-01', acceptedTerms: 'TERMS:v1 PRIVACY:v2' });
  await krtu.ready();
  assert.equal(krtu.track('button', { name: 'x' }), false);
  await krtu.incrementStat('coins', 4);
  await krtu.flush();
  assert.equal(sent.length, 0);
  assert.deepEqual(ops.map((o) => `${o.key}:${o.value}`), ['coins:4']);
  await krtu.shutdown();
});

test('the session opens once per player and its id rides on the events', async () => {
  const server = new FakeServer();
  guestRoutes(server);
  configRoute(server, {});
  const sent: any[] = [];
  acceptEvents(server, sent);
  server.on('POST', '/v1/sessions', (call) => ({
    status: 201,
    json: { session: { id: 'ses_aaaaaaaaaaaaaaaaaaaa', startedAt: new Date().toISOString() }, heartbeatSeconds: 60, serverTime: new Date().toISOString(), echo: call.json },
  }));
  const krtu = await Krtuworks.initialize(options(server, { sessions: true, device: { os: 'Linux', screenWidth: 1920, screenHeight: 1080 } }));
  await krtu.signInAsGuest({ birthDate: '2000-01-01', acceptedTerms: 'TERMS:v1 PRIVACY:v2' });
  await krtu.ready();
  krtu.track('screen_view', { screen: 'menu' });
  await krtu.flush();
  const open = server.calls.find((c) => c.path === '/v1/sessions')!;
  assert.equal(open.json.platform, 'WEB');
  assert.equal(open.json.build, '1.0.0');
  assert.equal(open.json.device.os, 'Linux');
  assert.equal(open.headers.get('x-krtu-build'), '1.0.0');
  assert.equal(sent[0].sessionId, 'ses_aaaaaaaaaaaaaaaaaaaa');
  assert.equal(server.count('POST', '/v1/sessions'), 1);
  await krtu.shutdown();
  assert.equal(server.count('POST', '/v1/sessions/ses_aaaaaaaaaaaaaaaaaaaa/end'), 1);
});

test("a merged account's waiting queue moves only when the server confirms the merge", async () => {
  const server = new FakeServer();
  guestRoutes(server, 'pw_target_aaaaaaaaaa');
  configRoute(server, {});
  const sent: any[] = [];
  acceptEvents(server, sent);
  let confirmed = false;
  server.on('POST', '/v1/me/merge-check', () => ({ json: { confirmed } }));
  const store = memoryStore();
  // Left by the account that was merged away: one event and one stat waiting.
  await store.set('krtu:buried.test.web:events:pw_source_aaaaaaaaaa', {
    pending: [{ id: '0192f2a1-0000-7000-8000-000000000001', type: 'button', createdAt: new Date().toISOString(), launchId: '0192f2a1-0000-7000-8000-000000000002', monotonicMs: 5, data: { name: 'old' } }],
    batch: null,
    dropped: 0,
    reported: 0,
  });
  await store.set('krtu:buried.test.web:meta', { epoch: 0, waitingOwners: ['pw_source_aaaaaaaaaa'], guestRequest: null });
  const settled: string[] = [];
  const krtu = await Krtuworks.initialize(options(server, { store }));
  krtu.onMergeSettled((m) => settled.push(m.previousSubject));
  await krtu.signInAsGuest({ birthDate: '2000-01-01', acceptedTerms: 'TERMS:v1 PRIVACY:v2' });
  await krtu.ready();
  assert.equal(sent.length, 0, 'not confirmed: the queue waits for its own account');
  assert.deepEqual(settled, []);
  confirmed = true;
  await (krtu as unknown as { p: { arrival: { settle(): Promise<void> } } }).p.arrival.settle();
  assert.deepEqual(settled, ['pw_source_aaaaaaaaaa']);
  assert.deepEqual(sent.map((e) => e.data.name), ['old'], 'confirmed: the waiting event went with this token');
  await krtu.shutdown();
});

test('a save answered 202 is asked about until final; a relaunch finishes a lost one with the same upload id', async () => {
  const server = new FakeServer();
  guestRoutes(server);
  configRoute(server, {});
  acceptEvents(server, []);
  const version = { id: 'fil_aaaaaaaaaaaaaaaaaaaa', slot: 'save-1', device: null, generation: 1, sizeBytes: 3, sha256: 'x', platform: 'WEB', build: '1.0.0', savedAt: new Date().toISOString(), fromMerge: false };
  let polls = 0;
  const keys: string[] = [];
  server.on('PUT', '/v1/apps/buried/files/save-1', (call) => {
    keys.push(call.headers.get('idempotency-key')!);
    assert.equal(call.headers.get('if-none-match'), '*');
    return keys.length === 1 ? { status: 202, json: { uploadId: keys[0], status: 'PENDING', file: null, code: null } } : { status: 201, json: { uploadId: keys[0], status: 'ACTIVATED', file: version } };
  });
  server.on('GET', `/v1/apps/buried/files`, () => ({ json: { slots: [{ key: 'save-1', kind: 'SAVE', name: 'Save', retired: false, file: version, conflict: null, devices: [] }], limits: {} } }));
  const store = memoryStore();
  const krtu = await Krtuworks.initialize(options(server, { store }));
  await krtu.signInAsGuest({ birthDate: '2000-01-01', acceptedTerms: 'TERMS:v1 PRIVACY:v2' });
  await krtu.ready();
  // The status route is per upload id: PENDING once more, then ACTIVATED.
  const statusRoute = (id: string) =>
    server.on('GET', `/v1/apps/buried/files/save-1/uploads/${id}`, () => {
      polls += 1;
      return { json: { uploadId: id, status: polls < 2 ? 'PENDING' : 'ACTIVATED', file: polls < 2 ? null : { id: version.id, generation: 1 }, code: null } };
    });
  const saving = krtu.files.save('save-1', new Uint8Array([1, 2, 3]), { base: null });
  await new Promise((r) => setTimeout(r, 20));
  statusRoute(keys[0]!);
  const saved = await saving;
  assert.equal(saved.id, version.id);
  assert.equal(polls, 2);
  await krtu.shutdown();

  // A lost answer: the upload stays in the store; the next launch sends it again with the same id.
  server.offline.add('/v1/apps/buried/files/save-1');
  const relaunchStore = store;
  const first = await Krtuworks.initialize(options(server, { store: relaunchStore }));
  await first.ready();
  await assert.rejects(first.files.save('save-1', new Uint8Array([9]), { base: null }), (e: unknown) => isKrtuworksError(e, 'network_error'));
  await first.shutdown();
  server.offline.clear();
  const before = keys.length;
  const second = await Krtuworks.initialize(options(server, { store: relaunchStore }));
  await second.ready();
  assert.equal(keys.length, before + 1, 'resumed on launch');
  const lostKey = server.calls.filter((c) => c.method === 'PUT').slice(-2)[0]!.headers.get('idempotency-key');
  assert.equal(keys[keys.length - 1], lostKey, 'with the same upload id');
  await second.shutdown();
});

test('a guest is reminded to link a Krtuworks ID at the first achievement, once per quiet window (control: none when the app turns it off)', async () => {
  const server = new FakeServer();
  guestRoutes(server);
  const route = configRoute(server, { linkReminder: { everyDays: 3 } });
  server.on('POST', '/v1/me/progress', (call) => ({ json: { results: call.json.ops.map((o: any) => ({ opId: o.opId, status: 'applied', type: o.type, key: o.key })) } }));
  acceptEvents(server, []);
  const store = memoryStore();
  const krtu = await Krtuworks.initialize(options(server, { store }));
  await krtu.refreshConfig();
  await krtu.signInAsGuest({ birthDate: '2000-01-01', acceptedTerms: 'TERMS:v1 PRIVACY:v2' });
  await krtu.ready();
  const reasons: string[] = [];
  krtu.onLinkReminder((r) => reasons.push(r));
  await krtu.unlockAchievement('first_win');
  await krtu.unlockAchievement('second_win');
  assert.deepEqual(reasons, ['first_achievement'], 'once: the second achievement is not a first, and the window is quiet');
  await krtu.shutdown();

  const off = new FakeServer();
  guestRoutes(off, 'pw_other_aaaaaaaaaaaa');
  configRoute(off, { linkReminder: { enabled: false } });
  acceptEvents(off, []);
  const quiet = await Krtuworks.initialize(options(off));
  await quiet.refreshConfig();
  await quiet.signInAsGuest({ birthDate: '2000-01-01', acceptedTerms: 'TERMS:v1 PRIVACY:v2' });
  const none: string[] = [];
  quiet.onLinkReminder((r) => none.push(r));
  await quiet.unlockAchievement('first_win');
  assert.deepEqual(none, []);
  await quiet.shutdown();
  void route;
});

test('a save still being written when the player changes ends with context_changed; it is not asked about with the new token', async () => {
  const server = new FakeServer();
  guestRoutes(server);
  configRoute(server, {});
  acceptEvents(server, []);
  server.on('PUT', '/v1/apps/buried/files/save-1', (call) => ({ status: 202, json: { uploadId: call.headers.get('idempotency-key'), status: 'PENDING', file: null, code: null } }));
  const krtu = await Krtuworks.initialize(options(server));
  await krtu.signInAsGuest({ birthDate: '2000-01-01', acceptedTerms: 'TERMS:v1 PRIVACY:v2' });
  await krtu.ready();
  const saving = krtu.files.save('save-1', new Uint8Array([1]), { base: null });
  await new Promise((r) => setTimeout(r, 50));
  await krtu.signOut();
  await assert.rejects(saving, (e: unknown) => isKrtuworksError(e, 'context_changed'));
  assert.equal(server.calls.filter((c) => c.path.includes('/uploads/')).length, 0, 'no status call under another player');
  await krtu.shutdown();
});

test('a read that a newer local save overtook says so', async () => {
  const server = new FakeServer();
  guestRoutes(server);
  configRoute(server, {});
  acceptEvents(server, []);
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  server.on('GET', '/v1/apps/buried/files/save-1', async () => {
    await gate;
    return { body: new Uint8Array([7]), headers: { etag: '"fil_aaaaaaaaaaaaaaaaaaaa"', 'x-krtu-generation': '1' } };
  });
  server.on('PUT', '/v1/apps/buried/files/save-1', () => ({ status: 409, json: { error: { code: 'file_conflict', message: 'x' } } }));
  const krtu = await Krtuworks.initialize(options(server));
  await krtu.signInAsGuest({ birthDate: '2000-01-01', acceptedTerms: 'TERMS:v1 PRIVACY:v2' });
  await krtu.ready();
  const reading = krtu.files.read('save-1');
  await new Promise((r) => setTimeout(r, 20));
  await krtu.files.save('save-1', new Uint8Array([8]), { base: 'fil_aaaaaaaaaaaaaaaaaaaa' }).catch(() => undefined);
  release();
  const read = await reading;
  assert.equal(read!.newerLocalSave, true);
  const plain = await krtu.files.read('save-1');
  assert.equal(plain!.newerLocalSave, false, 'control: a read with no save in between');
  await krtu.shutdown();
});

test('a platform sync answers what to clear there (support took it back); control: an older server without the list gives none', async () => {
  for (const answer of [{ unlockedHere: ['steam_only'], toPlatform: ['ACH_KRTU_ONLY'], toClear: ['ACH_TAKEN_BACK'] }, { unlockedHere: [], toPlatform: [] }]) {
    const server = new FakeServer();
    guestRoutes(server);
    configRoute(server, {});
    acceptEvents(server, []);
    let sentUnlocked: unknown = null;
    server.on('POST', '/v1/me/progress/platform-sync', (call) => {
      sentUnlocked = JSON.parse(new TextDecoder().decode(call.raw)).unlocked;
      return { json: { ...answer, serverTime: new Date().toISOString() } };
    });
    const krtu = await Krtuworks.initialize(options(server));
    await krtu.signInAsGuest({ birthDate: '2000-01-01', acceptedTerms: 'TERMS:v1 PRIVACY:v2' });
    await krtu.ready();
    const synced = await krtu.syncPlatformAchievements(['ACH_STEAM_ONLY', 'ACH_TAKEN_BACK']);
    assert.deepEqual(sentUnlocked, ['ACH_STEAM_ONLY', 'ACH_TAKEN_BACK']);
    assert.deepEqual(synced, { unlockedHere: answer.unlockedHere, toPlatform: answer.toPlatform, toClear: answer.toClear ?? [] });
    await krtu.shutdown();
  }
});

test("a platform sync names the open session (the server mirrors only with the account it proved), and the server's mismatch reaches the game; control: no session, none sent", async () => {
  const server = new FakeServer();
  guestRoutes(server);
  configRoute(server, {});
  acceptEvents(server, []);
  server.on('POST', '/v1/sessions', () => ({
    status: 201,
    json: { session: { id: 'ses_bbbbbbbbbbbbbbbbbbbb', startedAt: new Date().toISOString() }, heartbeatSeconds: 60, serverTime: new Date().toISOString() },
  }));
  const bodies: any[] = [];
  let mismatch = false;
  server.on('POST', '/v1/me/progress/platform-sync', (call) => {
    bodies.push(call.json);
    if (mismatch) return { status: 409, json: { error: { code: 'platform_link_mismatch', message: 'Not mirrored.' }, platform: 'STEAM', state: 'PENDING_CONSENT' } };
    return { json: { unlockedHere: [], toPlatform: [], toClear: [], serverTime: new Date().toISOString() } };
  });
  const krtu = await Krtuworks.initialize(options(server, { sessions: true }));
  await krtu.signInAsGuest({ birthDate: '2000-01-01', acceptedTerms: 'TERMS:v1 PRIVACY:v2' });
  await krtu.ready();
  await krtu.syncPlatformAchievements([]);
  assert.equal(bodies[0].sessionId, 'ses_bbbbbbbbbbbbbbbbbbbb');
  mismatch = true;
  await assert.rejects(krtu.syncPlatformAchievements([]), (err: any) => err.code === 'platform_link_mismatch' && err.status === 409 && err.details?.state === 'PENDING_CONSENT');
  await krtu.shutdown();

  const quiet = new FakeServer();
  guestRoutes(quiet);
  configRoute(quiet, {});
  acceptEvents(quiet, []);
  const quietBodies: any[] = [];
  quiet.on('POST', '/v1/me/progress/platform-sync', (call) => {
    quietBodies.push(call.json);
    return { json: { unlockedHere: [], toPlatform: [], toClear: [], serverTime: new Date().toISOString() } };
  });
  const plain = await Krtuworks.initialize(options(quiet));
  await plain.signInAsGuest({ birthDate: '2000-01-01', acceptedTerms: 'TERMS:v1 PRIVACY:v2' });
  await plain.ready();
  await plain.syncPlatformAchievements([]);
  assert.equal('sessionId' in quietBodies[0], false);
  assert.equal(quiet.count('POST', '/v1/sessions'), 0);
  await plain.shutdown();
});

test("another tab's different player taken up on a refresh is an identity change: listeners are told once and B gets a session (control: only a refresh of A is silent)", async () => {
  const A = 'pw_guest_aaaaaaaaaaaa';
  const B = 'pw_other_bbbbbbbbbbbb';
  for (const otherPlayer of [true, false]) {
    const server = new FakeServer();
    guestRoutes(server, A);
    configRoute(server, {});
    acceptEvents(server, []);
    const sessionFor: string[] = [];
    server.on('POST', '/v1/sessions', (call) => {
      const token = (call.headers.get('authorization') ?? '').replace(/^Bearer /, '');
      sessionFor.push(JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString()).sub);
      return { status: 201, json: { session: { id: `ses_${String(sessionFor.length).padStart(20, 'a')}`, startedAt: new Date().toISOString() }, heartbeatSeconds: 60, serverTime: new Date().toISOString() } };
    });
    const store = memoryStore();
    const tab1 = await Krtuworks.initialize(options(server, { store, sessions: true }));
    await tab1.signInAsGuest({ birthDate: '2000-01-01', acceptedTerms: 'TERMS:v1 PRIVACY:v2' });
    await tab1.ready();
    assert.deepEqual(sessionFor, [A]);
    const changes: Array<{ type: string; subject?: string }> = [];
    tab1.onIdentityChange((c) => changes.push({ type: c.type, subject: 'player' in c ? c.player.subject : undefined }));
    let first = true;
    server.on('GET', '/v1/me/bug-reports', async () => {
      if (!first) return { json: { reports: [], serverTime: new Date().toISOString() } };
      first = false;
      // Tab 2 writes its tokens (B, or a fresher A) while tab 1's call is on its way; tab 1's token is then refused.
      const exp = Math.floor(Date.now() / 1000) + 600;
      const subject = otherPlayer ? B : A;
      await store.set('krtu:buried.test.web:tokens', {
        kind: 'guest', subject, username: null, picture: null,
        accessToken: fakeJwt({ sub: subject, aud: 'devapi', exp, scope: 'app:player', n: 'tab2' }), accessExpiresAt: exp * 1000, refreshToken: 'rt-tab2',
      });
      return { status: 401, json: { error: { code: 'token_expired', message: 'x' } } };
    });
    if (otherPlayer) {
      await assert.rejects(tab1.myBugReports(), (e: unknown) => isKrtuworksError(e, 'context_changed'));
      await tab1.ready();
      assert.deepEqual(changes, [{ type: 'guest', subject: B }], 'told exactly once, of B');
      assert.equal(tab1.player?.subject, B);
      assert.deepEqual(sessionFor, [A, B], "B's session opened by the settle after the change");
    } else {
      assert.deepEqual(await tab1.myBugReports(), []);
      await tab1.ready();
      assert.deepEqual(changes, [], 'a plain refresh by another tab is silent');
      assert.deepEqual(sessionFor, [A]);
    }
    await tab1.shutdown();
  }
});

const GUEST = { birthDate: '2000-01-01', acceptedTerms: 'TERMS:v1 PRIVACY:v2' };

/** From now on the device's guest key signs in as `sub` (another player on the same device). */
function signInAs(server: FakeServer, sub: string): void {
  server.on('POST', '/oidc/token', () => ({ json: tokenAnswer(sub) }));
}

test("an A/B group's value is used only while the A/B module is on (control: with the module on the group's value wins)", async () => {
  for (const abOn of [true, false]) {
    const server = new FakeServer();
    guestRoutes(server);
    configRoute(server, { difficulty: 100, ...(abOn ? {} : { modules: { abTests: false } }) });
    acceptEvents(server, []);
    server.on('GET', '/v1/me/experiments', () => ({ json: { experiments: [{ key: 'exp_hard', configKey: 'difficulty', group: 'B', value: 200 }] } }));
    const krtu = await Krtuworks.initialize(options(server));
    await krtu.signInAsGuest(GUEST);
    await krtu.ready();
    await krtu.refreshExperiments();
    assert.equal(krtu.value('difficulty'), abOn ? 200 : 100);
    await krtu.shutdown();
  }
});

test("another player does not inherit the last player's A/B values or statistics choice (control: B's own answers apply)", async () => {
  const A = 'pw_guest_aaaaaaaaaaaa';
  const B = 'pw_other_bbbbbbbbbbbb';
  const server = new FakeServer();
  guestRoutes(server, A);
  configRoute(server, { difficulty: 100 });
  acceptEvents(server, []);
  let optedOut = true;
  server.on('GET', '/v1/me/telemetry-opt-out', () => ({ json: { optedOut, updatedAt: null } }));
  let groupValue = 200;
  server.on('GET', '/v1/me/experiments', () => ({ json: { experiments: [{ key: 'exp_hard', configKey: 'difficulty', group: 'B', value: groupValue }] } }));
  const krtu = await Krtuworks.initialize(options(server));
  await krtu.signInAsGuest(GUEST);
  await krtu.ready();
  await krtu.refreshExperiments();
  assert.equal(krtu.value('difficulty'), 200);
  assert.equal(krtu.track('button', { name: 'x' }), false, 'A turned statistics off');

  await krtu.signOut();
  signInAs(server, B);
  // B's choice cannot be read (no answer): B has none kept, so B is on.
  server.offline.add('/v1/me/telemetry-opt-out');
  await krtu.signInAsGuest(GUEST);
  await krtu.ready();
  assert.equal(krtu.player?.subject, B);
  assert.equal(krtu.value('difficulty'), 100, "A's group is gone");
  assert.equal(krtu.track('button', { name: 'x' }), true, "A's choice is gone");

  server.offline.delete('/v1/me/telemetry-opt-out');
  groupValue = 150;
  await krtu.refreshExperiments();
  assert.equal(krtu.value('difficulty'), 150, "B's own group");
  assert.equal(await krtu.getTelemetryOptOut(), true, "B's own choice");
  await krtu.shutdown();
});

test("a sign-out started for one sign-in leaves a sign-in made while the queue was being sent, of another player or the same one (controls: signing in after it ends stays; a refresh meanwhile is the same sign-in and is signed out)", async () => {
  const A = 'pw_guest_aaaaaaaaaaaa';
  const B = 'pw_acct_bbbbbbbbbbbb';
  for (const order of ['other', 'same', 'after', 'refresh'] as const) {
    const server = new FakeServer();
    guestRoutes(server);
    configRoute(server, {});
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    server.on('POST', '/v1/events', async (call) => {
      if (order !== 'after') await held;
      const body = JSON.parse(new TextDecoder().decode(call.raw));
      return { json: { batchId: body.batchId, accepted: body.events.map((e: { id: string }) => e.id), duplicate: [], rejected: [], retry: [], telemetry: true } };
    });
    server.on('GET', '/v1/me/telemetry-opt-out', () => ({ json: { optedOut: false, updatedAt: null } }));
    const revoked: string[] = [];
    server.on('POST', '/oidc/token/revocation', (call) => {
      revoked.push(call.form!.get('token')!);
      return { status: 200 };
    });
    const krtu = await Krtuworks.initialize(options(server));
    await krtu.signInAsGuest(GUEST);
    await krtu.ready();
    krtu.track('screen_view', { screen: 'menu' });
    let newRefresh: unknown = null;
    const signIn = async (sub: string) => {
      const q = new URL(await krtu.signInUrl()).searchParams;
      const answer = tokenAnswer(sub, { nonce: q.get('nonce') });
      newRefresh = answer.refresh_token;
      server.on('POST', '/oidc/token', () => ({ json: answer }));
      await krtu.completeSignIn(`https://play.example/callback?code=c&state=${q.get('state')}`);
    };
    const out = krtu.signOut();
    if (order === 'after') {
      await out;
      await signIn(B);
    } else {
      while (server.count('POST', '/v1/events') === 0) await new Promise((r) => setTimeout(r, 5));
      if (order === 'other') await signIn(B);
      if (order === 'same') await signIn(A);
      if (order === 'refresh') await (krtu as unknown as { p: { identity: { accessToken(force: boolean): Promise<string> } } }).p.identity.accessToken(true);
      release();
      await out;
    }
    const expected = order === 'other' || order === 'after' ? B : order === 'same' ? A : undefined;
    assert.equal(krtu.player?.subject, expected, `${order}: who is signed in`);
    assert.equal(revoked.length, order === 'same' ? 0 : 1, `${order}: a newer sign-in of the same player lives on the grant the old token belongs to, so nothing is revoked`);
    if (order === 'other' || order === 'same') assert.notEqual(revoked[0], newRefresh, `${order}: the new sign-in's token is not revoked`);
    await krtu.shutdown();
  }
});

const subjectOf = (authorization: string | null): unknown => JSON.parse(Buffer.from((authorization ?? '').split('.')[1] ?? '', 'base64url').toString() || '{}').sub;

test("a sign-out's late steps leave a sign-in made meanwhile alone: the notice is not told after it, and a new sign-in of the same player keeps its session (control: a sign-out with nothing in between ends the session and tells signed_out)", async () => {
  const A = 'pw_guest_aaaaaaaaaaaa';
  const B = 'pw_acct_bbbbbbbbbbbb';
  for (const order of ['other', 'same', 'alone'] as const) {
    const server = new FakeServer();
    guestRoutes(server);
    configRoute(server, {});
    let releaseEvents!: () => void;
    const eventsHeld = new Promise<void>((r) => (releaseEvents = r));
    server.on('POST', '/v1/events', async (call) => {
      if (order === 'same') await eventsHeld;
      const body = JSON.parse(new TextDecoder().decode(call.raw));
      return { json: { batchId: body.batchId, accepted: body.events.map((e: { id: string }) => e.id), duplicate: [], rejected: [], retry: [], telemetry: true } };
    });
    // The player who signs in meanwhile (B) turned statistics off; A has them on, so A's sign-out has a queue to send.
    server.on('GET', '/v1/me/telemetry-opt-out', (call) => ({ json: { optedOut: subjectOf(call.headers.get('authorization')) === B, updatedAt: null } }));
    server.on('POST', '/v1/sessions', () => ({
      status: 201,
      json: { session: { id: 'ses_aaaaaaaaaaaaaaaaaaaa', startedAt: new Date().toISOString() }, heartbeatSeconds: 60, serverTime: new Date().toISOString() },
    }));
    server.on('POST', '/v1/sessions/ses_aaaaaaaaaaaaaaaaaaaa/end', () => ({ json: { ended: true } }));
    let releaseRevocation!: () => void;
    const revocationHeld = new Promise<void>((r) => (releaseRevocation = r));
    server.on('POST', '/oidc/token/revocation', async () => {
      if (order === 'other') await revocationHeld;
      return { status: 200 };
    });
    const krtu = await Krtuworks.initialize(options(server, { sessions: true }));
    const told: string[] = [];
    krtu.onIdentityChange((change) => told.push(change.type));
    await krtu.signInAsGuest(GUEST);
    await krtu.ready();
    krtu.track('screen_view', { screen: 'menu' });
    const signIn = async (sub: string) => {
      const q = new URL(await krtu.signInUrl()).searchParams;
      server.on('POST', '/oidc/token', () => ({ json: tokenAnswer(sub, { nonce: q.get('nonce') }) }));
      await krtu.completeSignIn(`https://play.example/callback?code=c&state=${q.get('state')}`);
    };
    const session = () => (krtu as unknown as { p: { sessions: { session: unknown } } }).p.sessions.session;
    const out = krtu.signOut();
    if (order === 'other') {
      while (server.count('POST', '/oidc/token/revocation') === 0) await new Promise((r) => setTimeout(r, 5));
      await signIn(B);
      await krtu.ready();
      assert.ok(session(), "other: B's session is open before A's sign-out finishes");
      told.length = 0;
      releaseRevocation();
    }
    if (order === 'same') {
      while (server.count('POST', '/v1/events') === 0) await new Promise((r) => setTimeout(r, 5));
      await signIn(A);
      told.length = 0;
      releaseEvents();
    }
    await out;
    // A's queue was still on its way when A signed in again: that sign-in settles once it is sent.
    await krtu.ready();
    if (order === 'alone') {
      assert.equal(krtu.player, null, 'alone: signed out');
      assert.deepEqual(told.slice(-1), ['signed_out'], 'alone: signed_out told');
      assert.equal(session(), null, 'alone: the session ended');
      assert.equal(server.count('POST', '/v1/sessions/ses_aaaaaaaaaaaaaaaaaaaa/end'), 1, 'alone: ended at the server');
    } else {
      assert.equal(krtu.player?.subject, order === 'other' ? B : A, `${order}: still signed in`);
      assert.deepEqual(told, [], `${order}: nothing told after the sign-in`);
      assert.ok(session(), `${order}: the session is open`);
      if (order === 'other') assert.equal(krtu.track('button', { name: 'x' }), false, "other: B's statistics choice holds");
    }
    if (order === 'same') assert.equal(server.count('POST', '/v1/sessions/ses_aaaaaaaaaaaaaaaaaaaa/end'), 0, 'same: the session was not ended');
    await krtu.shutdown();
  }
});

test("a statistics choice read from the device that comes back late is not applied over a newer player or a newer choice (control: with nothing in between it is applied)", async () => {
  const A = 'pw_guest_aaaaaaaaaaaa';
  const B = 'pw_acct_bbbbbbbbbbbb';
  for (const order of ['other', 'set', 'alone'] as const) {
    const server = new FakeServer();
    guestRoutes(server);
    configRoute(server, {});
    acceptEvents(server, []);
    server.on('GET', '/v1/me/telemetry-opt-out', (call) => ({ json: { optedOut: subjectOf(call.headers.get('authorization')) === B, updatedAt: null } }));
    server.on('PUT', '/v1/me/telemetry-opt-out', () => ({ json: { optedOut: true, updatedAt: new Date().toISOString() } }));
    server.on('POST', '/oidc/token/revocation', () => ({ status: 200 }));
    // The device read of A's choice is held; it answers with what was kept when it was asked.
    const inner = memoryStore();
    let hold = false;
    let held = 0;
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    const store = {
      ...inner,
      async get<T>(key: string): Promise<T | undefined> {
        const value = await inner.get<T>(key);
        if (hold && key.endsWith(`:optout:${A}`)) {
          hold = false;
          held += 1;
          await released;
        }
        return value;
      },
    };
    const krtu = await Krtuworks.initialize(options(server, { store }));
    await krtu.signInAsGuest(GUEST);
    await krtu.ready();
    assert.equal(krtu.track('button', { name: 'a' }), true, `${order}: A has statistics on`);
    hold = true;
    const late = krtu.getTelemetryOptOut();
    while (held === 0) await new Promise((r) => setTimeout(r, 5));
    if (order === 'other') {
      await krtu.signOut();
      const q = new URL(await krtu.signInUrl()).searchParams;
      server.on('POST', '/oidc/token', () => ({ json: tokenAnswer(B, { nonce: q.get('nonce') }) }));
      await krtu.completeSignIn(`https://play.example/callback?code=c&state=${q.get('state')}`);
      await krtu.ready();
      assert.equal(krtu.track('button', { name: 'b' }), false, "other: B's choice is loaded");
    }
    if (order === 'set') await krtu.setTelemetryOptOut(true);
    release();
    await late;
    if (order === 'other') {
      assert.equal(krtu.player?.subject, B, 'other: B plays');
      assert.equal(krtu.track('button', { name: 'x' }), false, "other: B's choice holds");
    }
    if (order === 'set') assert.equal(krtu.track('button', { name: 'x' }), false, 'set: the newer choice holds');
    if (order === 'alone') assert.equal(krtu.track('button', { name: 'x' }), true, 'alone: the read is applied');
    await krtu.shutdown();
  }
});

test("a choice saved on the device lands after an earlier save of the same key, even when the store finishes them out of order (control: in order the choice is kept)", async () => {
  const A = 'pw_guest_aaaaaaaaaaaa';
  for (const order of ['late', 'in-order'] as const) {
    const server = new FakeServer();
    guestRoutes(server);
    configRoute(server, {});
    acceptEvents(server, []);
    server.on('GET', '/v1/me/telemetry-opt-out', () => ({ json: { optedOut: false, updatedAt: null } }));
    server.on('PUT', '/v1/me/telemetry-opt-out', () => ({ json: { optedOut: true, updatedAt: new Date().toISOString() } }));
    // The store holds the next write of A's choice; a write after it may finish first.
    const inner = memoryStore();
    let hold = false;
    let held = 0;
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    const store = {
      ...inner,
      async set(key: string, value: unknown): Promise<void> {
        if (hold && key.endsWith(`:optout:${A}`)) {
          hold = false;
          held += 1;
          await released;
        }
        await inner.set(key, value);
      },
    };
    const krtu = await Krtuworks.initialize(options(server, { store }));
    await krtu.signInAsGuest(GUEST);
    await krtu.ready();
    hold = order === 'late';
    const reading = krtu.getTelemetryOptOut();
    if (order === 'late') while (held === 0) await new Promise((r) => setTimeout(r, 5));
    else await reading;
    const setting = krtu.setTelemetryOptOut(true);
    while (server.count('PUT', '/v1/me/telemetry-opt-out') === 0) await new Promise((r) => setTimeout(r, 5));
    release();
    await setting;
    await reading;
    const key = (await inner.keys('')).find((k) => k.endsWith(`:optout:${A}`))!;
    assert.equal(await inner.get(key), true, `${order}: the device keeps the choice the player made`);
    await krtu.shutdown();
    // The next launch, with the choice server out of reach, goes by what the device kept.
    server.offline.add('/v1/me/telemetry-opt-out');
    const again = await Krtuworks.initialize(options(server, { store: inner }));
    await again.ready();
    assert.equal(again.track('button', { name: 'x' }), false, `${order}: statistics stay off after a restart`);
    await again.shutdown();
  }
});

test("a statistics choice set in another tab is not undone by this tab's older read (control: a read that ends first leaves the choice to the later set)", async () => {
  for (const order of ['late', 'in-order'] as const) {
    const server = new FakeServer();
    guestRoutes(server);
    configRoute(server, {});
    acceptEvents(server, []);
    let optedOut = false;
    let hold: Promise<void> | null = null;
    let release!: () => void;
    server.on('GET', '/v1/me/telemetry-opt-out', async () => {
      const answer = { json: { optedOut, updatedAt: null } };
      if (hold) await hold;
      return answer;
    });
    server.on('PUT', '/v1/me/telemetry-opt-out', (call) => {
      optedOut = JSON.parse(new TextDecoder().decode(call.raw)).optedOut === true;
      return { json: { optedOut, updatedAt: new Date().toISOString() } };
    });
    // Two tabs: two SDKs on one device store, with the same player.
    const store = memoryStore();
    const first = await Krtuworks.initialize(options(server, { store }));
    await first.signInAsGuest(GUEST);
    await first.ready();
    const second = await Krtuworks.initialize(options(server, { store }));
    await second.ready();
    const gets = server.count('GET', '/v1/me/telemetry-opt-out');
    hold = new Promise<void>((r) => (release = r));
    const reading = first.getTelemetryOptOut();
    while (server.count('GET', '/v1/me/telemetry-opt-out') === gets) await new Promise((r) => setTimeout(r, 5));
    if (order === 'in-order') {
      release();
      await reading;
    }
    hold = null;
    await second.setTelemetryOptOut(true);
    release();
    await reading;
    const key = (await store.keys('')).find((k) => k.endsWith(':optout:pw_guest_aaaaaaaaaaaa'))!;
    assert.equal(await store.get(key), true, `${order}: the device keeps the choice made in the other tab`);
    assert.equal(await first.getTelemetryOptOut().then(() => first.track('button', { name: 'x' })), false, `${order}: the first tab follows it`);
    await first.shutdown();
    await second.shutdown();
    server.offline.add('/v1/me/telemetry-opt-out');
    const again = await Krtuworks.initialize(options(server, { store }));
    await again.ready();
    assert.equal(again.track('button', { name: 'x' }), false, `${order}: statistics stay off after a restart`);
    await again.shutdown();
  }
});

test('an A/B answer that arrives after the player changed is not kept for the new player', async () => {
  const B = 'pw_other_bbbbbbbbbbbb';
  const server = new FakeServer();
  guestRoutes(server);
  configRoute(server, { difficulty: 100 });
  acceptEvents(server, []);
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  server.on('GET', '/v1/me/experiments', async () => {
    await held;
    return { json: { experiments: [{ key: 'exp_hard', configKey: 'difficulty', group: 'B', value: 200 }] } };
  });
  const krtu = await Krtuworks.initialize(options(server));
  await krtu.signInAsGuest(GUEST);
  await krtu.ready();
  const asked = krtu.refreshExperiments().catch((e) => e);
  await new Promise((r) => setTimeout(r, 20));
  await krtu.signOut();
  signInAs(server, B);
  await krtu.signInAsGuest(GUEST);
  await krtu.ready();
  release();
  await asked;
  assert.equal(krtu.player?.subject, B);
  assert.equal(krtu.value('difficulty'), 100);
  await krtu.shutdown();
});

test('a session open still on its way when the SDK shuts down does not come back: no heartbeat, the late session is ended (control: a normal open beats)', async () => {
  for (const shutDown of [true, false]) {
    const server = new FakeServer();
    guestRoutes(server);
    configRoute(server, {});
    acceptEvents(server, []);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    server.on('POST', '/v1/sessions', async () => {
      await held;
      return { status: 201, json: { session: { id: 'ses_aaaaaaaaaaaaaaaaaaaa', startedAt: new Date().toISOString() }, heartbeatSeconds: 0.05, serverTime: new Date().toISOString() } };
    });
    server.onPrefix('POST', '/v1/sessions/', () => ({ json: { nextHeartbeatSeconds: 0.05 } }));
    const krtu = await Krtuworks.initialize(options(server, { sessions: true }));
    await krtu.signInAsGuest(GUEST);
    await new Promise((r) => setTimeout(r, 30));
    if (shutDown) await krtu.shutdown();
    release();
    await krtu.ready();
    await new Promise((r) => setTimeout(r, 200));
    const beats = server.count('POST', '/v1/sessions/ses_aaaaaaaaaaaaaaaaaaaa/heartbeat');
    if (shutDown) {
      assert.equal(beats, 0, 'no heartbeat after shutdown');
      assert.equal(server.count('POST', '/v1/sessions/ses_aaaaaaaaaaaaaaaaaaaa/end'), 1, 'the session the late answer named is ended');
    } else {
      assert.ok(beats >= 1, 'a session that opened normally beats');
      await krtu.shutdown();
    }
  }
});

test('without a store and without IndexedDB, creating the client fails with store_required (control: an explicit memoryStore() works)', async () => {
  const server = new FakeServer();
  guestRoutes(server);
  const { store: _omitted, ...bare } = options(server);
  await assert.rejects(Krtuworks.initialize(bare), (e: unknown) => isKrtuworksError(e, 'store_required'));
  const krtu = await Krtuworks.initialize({ ...bare, store: memoryStore() });
  assert.equal(krtu.player, null);
  await krtu.shutdown();
});
