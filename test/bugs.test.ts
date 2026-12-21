import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newlyFixed, reportBody, screenshotType, type BugReportView } from '../src/bugs.js';
import { Krtuworks } from '../src/client.js';
import { resolveOptions } from '../src/config.js';
import { isKrtuworksError } from '../src/errors.js';
import { memoryStore } from '../src/store.js';
import { FakeServer, guestRoutes, options, tokenAnswer, type Reply } from './fakeServer.js';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const TERMS = { birthDate: '2000-01-01', acceptedTerms: 'TERMS:v1 PRIVACY:v2' };

function view(id: string, status: string, fixedIn: string | null = null): BugReportView {
  return { id, category: 'GAMEPLAY', description: 'x', platform: 'WEB', build: '1.0.0', createdAt: '2026-10-29T10:00:00Z', screenshot: false, status, fixedIn, fixedAt: null, duplicate: false };
}

function configRoute(server: FakeServer, config: Record<string, unknown> = {}) {
  server.on('GET', '/v1/apps/buried/config', () => ({ json: { appId: 'app_x', environment: 'TEST', platform: 'WEB', version: '1.0', config, switches: [], serverTime: new Date().toISOString() }, headers: { etag: '"v1"' } }));
  server.on('POST', '/v1/events', (call) => {
    const body = JSON.parse(new TextDecoder().decode(call.raw));
    return { json: { batchId: body.batchId, accepted: body.events.map((e: { id: string }) => e.id), duplicate: [], rejected: [], retry: [], telemetry: true } };
  });
  server.on('GET', '/v1/me/telemetry-opt-out', () => ({ json: { optedOut: false, updatedAt: null } }));
}

/** The server's bug endpoints: a report is kept once per reportId, its screenshot once. */
function bugRoutes(server: FakeServer, reports: Map<string, { id: string; body: any; shot: string | null }>, screenshot: () => Reply | null = () => null) {
  let seq = 0;
  server.on('POST', '/v1/me/bug-reports', (call) => {
    const known = reports.get(call.json.reportId);
    if (known) return { json: { created: false, report: { id: known.id } } };
    seq += 1;
    const id = `bug_${String(seq).padStart(20, 'a')}`;
    reports.set(call.json.reportId, { id, body: call.json, shot: null });
    return { status: 201, json: { created: true, report: { id } } };
  });
  for (let i = 1; i <= 5; i += 1) {
    server.on('PUT', `/v1/me/bug-reports/bug_${String(i).padStart(20, 'a')}/screenshot`, (call) => {
      const forced = screenshot();
      if (forced) return forced;
      const r = [...reports.values()].find((x) => call.path.includes(x.id))!;
      r.shot = call.headers.get('content-type');
      return { json: { report: { id: r.id, screenshot: true } } };
    });
  }
}

async function started(server: FakeServer, extra = {}) {
  guestRoutes(server);
  const krtu = await Krtuworks.initialize(options(server, extra));
  await krtu.refreshConfig();
  return krtu;
}

test('the picture type comes from its first bytes; anything else is not a screenshot', () => {
  assert.equal(screenshotType(PNG), 'image/png');
  assert.equal(screenshotType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg');
  assert.equal(screenshotType(new TextEncoder().encode('RIFF\0\0\0\0WEBPVP8 ')), 'image/webp');
  assert.equal(screenshotType(new TextEncoder().encode('GIF89a......')), null);
});

test('a report body carries the moment and is refused at once when it can never be taken; control: a full report passes', () => {
  const opts = resolveOptions({ ...options(new FakeServer()), device: { os: 'Linux', ramMb: 8192, gpu: undefined }, locale: 'tr-TR' });
  const context = { reportId: 'r1', opts, level: 'cave/2', fps: 59.94, events: [{ type: 'death', at: 't' }], log: 'boot' };
  assert.deepEqual(reportBody({ category: 'GAMEPLAY', description: '  The door  ' }, context), {
    reportId: 'r1', category: 'GAMEPLAY', description: 'The door', platform: 'WEB', build: '1.0.0', device: { os: 'Linux', ramMb: 8192 }, locale: 'tr-TR',
    level: 'cave/2', fps: 59.9, events: [{ type: 'death', at: 't' }], log: 'boot',
  });
  const refused = (fn: () => unknown) => assert.throws(fn, (e: unknown) => isKrtuworksError(e, 'invalid_request') && e.status === 400);
  refused(() => reportBody({ category: 'gameplay' as never, description: 'x' }, context));
  refused(() => reportBody({ category: 'CRASH', description: '   ' }, context));
  refused(() => reportBody({ category: 'CRASH', description: 'x'.repeat(4001) }, context));
  refused(() => reportBody({ category: 'CRASH', description: 'x', fps: 1001 }, context));
  refused(() => reportBody({ category: 'CRASH', description: 'x', position: { area: '', x: 1, y: 2 } }, context));
  refused(() => reportBody({ category: 'CRASH', description: 'x', level: 'x'.repeat(201) }, context));
  // control: what the SDK adds itself is cut to fit (the level it saw; its events, from the oldest), never refused
  const many = Array.from({ length: 50 }, (_, i) => ({ type: 'screen_view', at: String(i), data: { screen: 's'.repeat(1790) } }));
  const trimmed = reportBody({ category: 'OTHER', description: 'x' }, { ...context, level: 'l'.repeat(250), events: many }) as any;
  assert.equal(trimmed.level.length, 200);
  assert.ok(trimmed.events.length < 50 && trimmed.events.length > 40);
  assert.ok(JSON.stringify(trimmed.events).length <= 90_000);
  assert.equal(trimmed.events.at(-1).at, '49');
  // control: the player's level and frame rate win over what the SDK saw; nothing optional is sent empty
  const own = reportBody({ category: 'OTHER', description: 'x', level: 'boss', fps: 30 }, { ...context, opts: resolveOptions(options(new FakeServer())), events: [], log: '' });
  assert.deepEqual(own, { reportId: 'r1', category: 'OTHER', description: 'x', platform: 'WEB', build: '1.0.0', level: 'boss', fps: 30 });
});

test("fixes are told once; a device that never had the player's reports learns them without telling", () => {
  const reports = [view('bug_1', 'RESOLVED', '1.1'), view('bug_2', 'NEW')];
  const fresh = newlyFixed(reports, undefined);
  assert.deepEqual(fresh.fixed, []);
  assert.deepEqual(fresh.state.told, ['bug_1']);
  const madeHere = newlyFixed(reports, { told: [] });
  assert.deepEqual(madeHere.fixed.map((r) => r.id), ['bug_1']);
  const later = newlyFixed([view('bug_1', 'RESOLVED', '1.1'), view('bug_2', 'RESOLVED', '1.2')], madeHere.state);
  assert.deepEqual(later.fixed.map((r) => r.id), ['bug_2']);
});

test('a report waits on the device, goes with the last events, level, frame rate and log, then its screenshot; a lost answer sends the same report again', async () => {
  const server = new FakeServer();
  configRoute(server);
  const reports = new Map<string, { id: string; body: any; shot: string | null }>();
  bugRoutes(server, reports);
  const store = memoryStore();
  const krtu = await started(server, { store });
  await krtu.signInAsGuest(TERMS);
  await krtu.ready();
  await krtu.level.start({ world: 'cave', level: '2' });
  for (let i = 0; i < 55; i += 1) krtu.track('screen_view', { screen: `s${i}` });
  krtu.track('performance', { fps: 48.25 });
  krtu.log('loaded save 3');
  krtu.error(new Error('door stuck'));
  // Injected: the server keeps the report, its answer is lost on the way.
  const keep = server['routes'].get('POST /v1/me/bug-reports')!;
  server.on('POST', '/v1/me/bug-reports', async (call) => {
    await keep(call);
    throw new TypeError('fetch failed');
  });
  const { reportId } = await krtu.reportBug({ category: 'GAMEPLAY', description: 'The cave door does not open', screenshot: PNG.buffer.slice(0) as ArrayBuffer });
  const lost = await krtu.flush();
  assert.equal(lost.bugs.stoppedBy, 'network_error');
  assert.equal((await krtu.waiting()).bugReports, 1, 'kept on the device');
  await krtu.shutdown();
  server.on('POST', '/v1/me/bug-reports', keep);
  // The next launch sends it at the player's arrival: the same report (the server answers it is known), then its screenshot.
  const next = await Krtuworks.initialize(options(server, { store }));
  await next.ready();
  assert.equal((await next.waiting()).bugReports, 0);
  const second = await next.reportBug({ category: 'TEXT', description: 'A typo on the map' });
  assert.equal((await next.flush()).bugs.sent, 1);
  const posted = server.calls.filter((c) => c.path === '/v1/me/bug-reports' && c.method === 'POST').map((c) => c.json);
  assert.equal(posted.length, 3, 'the lost one, its resend, the second report');
  assert.deepEqual(posted[1], posted[0], 'the lost report went again exactly as made');
  assert.equal(reports.size, 2, 'The server has each report once');
  const body = reports.get(reportId)!.body;
  assert.equal(body.level, 'cave/2');
  assert.equal(body.fps, 48.3);
  assert.equal(body.events.length, 50, 'the last 50 events');
  assert.equal(body.events.at(-1).type, 'error');
  assert.match(body.log, /loaded save 3\n.*error Error: door stuck$/);
  assert.equal(reports.get(reportId)!.shot, 'image/png');
  assert.equal(reports.get(second.reportId)!.shot, null);
  await next.shutdown();
});

test('a report refused for good is dropped, one that cannot go now waits (control); a screenshot too late is let go, the report kept', async () => {
  const server = new FakeServer();
  configRoute(server);
  const reports = new Map<string, { id: string; body: any; shot: string | null }>();
  let shot: Reply | null = { status: 503, json: { error: { code: 'storage_not_ready', message: 'later' } } };
  bugRoutes(server, reports, () => shot);
  const krtu = await started(server);
  await krtu.signInAsGuest(TERMS);
  await krtu.ready();
  await krtu.reportBug({ category: 'CRASH', description: 'Crashed on load', screenshot: PNG });
  const busy = await krtu.flush();
  assert.equal(busy.bugs.stoppedBy, 'storage_not_ready');
  assert.equal(server.count('POST', '/v1/me/bug-reports'), 1);
  // The wait is in memory: the network coming back (a reset) sends it now.
  (krtu as unknown as { p: { bugs: { resetBackoff(): void } } }).p.bugs.resetBackoff();
  shot = { status: 409, json: { error: { code: 'screenshot_too_late', message: 'late' } } };
  const late = await krtu.flush();
  assert.equal(server.count('POST', '/v1/me/bug-reports'), 1, 'the report is in: only its screenshot was tried again');
  assert.deepEqual(late.bugs.dropped.map((d) => [d.code, d.screenshotOnly]), [['screenshot_too_late', true]]);
  assert.equal((await krtu.waiting()).bugReports, 0);
  server.on('POST', '/v1/me/bug-reports', () => ({ status: 400, json: { error: { code: 'platform_not_registered', message: 'no' } } }));
  await krtu.reportBug({ category: 'AUDIO', description: 'No sound' });
  const refused = await krtu.flush();
  assert.deepEqual(refused.bugs.dropped.map((d) => [d.code, d.screenshotOnly]), [['platform_not_registered', false]]);
  assert.equal((await krtu.waiting()).bugReports, 0);
  await krtu.shutdown();
});

test('bug reports off: refused at once and nothing kept; made before any player, a report goes with the first one', async () => {
  const off = new FakeServer();
  configRoute(off, { modules: { bugReports: false } });
  const k1 = await started(off);
  await assert.rejects(k1.reportBug({ category: 'OTHER', description: 'x' }), (e: unknown) => isKrtuworksError(e, 'module_disabled'));
  assert.equal((await k1.waiting()).bugReports, 0);
  await k1.shutdown();

  const server = new FakeServer();
  configRoute(server);
  const reports = new Map<string, { id: string; body: any; shot: string | null }>();
  bugRoutes(server, reports);
  const krtu = await started(server);
  await krtu.reportBug({ category: 'CONTROLS', description: 'The pad does nothing' });
  assert.equal((await krtu.flush()).bugs.sent, 0, 'no player yet');
  await krtu.signInAsGuest(TERMS);
  await krtu.ready();
  assert.equal(reports.size, 1, 'sent once the first player arrived');
  await krtu.shutdown();
});

test("the player's reports: a fix is told once to the game, never to no one; a device that only reads them tells nothing at first (control)", async () => {
  const server = new FakeServer();
  configRoute(server);
  bugRoutes(server, new Map());
  let list = [view('bug_old', 'RESOLVED', '0.9'), view('bug_open', 'NEW')];
  server.on('GET', '/v1/me/bug-reports', () => ({ json: { reports: list, serverTime: new Date().toISOString() } }));
  const krtu = await started(server);
  await krtu.signInAsGuest(TERMS);
  await krtu.ready();
  const told: string[] = [];
  assert.equal((await krtu.myBugReports()).length, 2, 'the first look learns what was already fixed');
  list = [view('bug_old', 'RESOLVED', '0.9'), view('bug_open', 'RESOLVED', '1.0.1')];
  await krtu.myBugReports();
  // No one listened yet: the fix waits for the next look instead of being lost.
  krtu.onBugFixed((r) => told.push(`${r.id}@${r.fixedIn}`));
  await krtu.myBugReports();
  await krtu.myBugReports();
  assert.deepEqual(told, ['bug_open@1.0.1'], 'told once, and not the fix the first look learned');

  // A device where the player reported: the next arrival checks by itself and tells the fix.
  const store = memoryStore();
  const other = new FakeServer();
  configRoute(other);
  bugRoutes(other, new Map());
  let mine = [view('bug_aaaaaaaaaaaaaaaaaaa1', 'NEW')];
  other.on('GET', '/v1/me/bug-reports', () => ({ json: { reports: mine, serverTime: new Date().toISOString() } }));
  const k2 = await started(other, { store });
  await k2.signInAsGuest(TERMS);
  await k2.ready();
  await k2.reportBug({ category: 'TEXT', description: 'Typo' });
  await k2.flush();
  await k2.shutdown();
  mine = [view('bug_aaaaaaaaaaaaaaaaaaa1', 'RESOLVED', '1.0.2')];
  const k3 = await Krtuworks.initialize(options(other, { store }));
  const toldAgain: string[] = [];
  k3.onBugFixed((r) => toldAgain.push(r.fixedIn ?? ''));
  await k3.ready();
  assert.deepEqual(toldAgain, ['1.0.2']);
  await k3.shutdown();
});

test("a player reports another player's picture by subject, with a reason from the list and a trimmed note; refused before any call when it can never be taken", async () => {
  const server = new FakeServer();
  configRoute(server);
  const seen: Array<{ path: string; body: unknown }> = [];
  server.on('POST', '/v1/players/pw_other_player/avatar-report', (call) => {
    seen.push({ path: call.path, body: call.json });
    return { json: { reported: true, already: seen.length > 1 } };
  });
  const krtu = await started(server);
  await krtu.signInAsGuest(TERMS);
  assert.deepEqual(await krtu.reportAvatar('pw_other_player', 'IMPERSONATION', '  pretends to be staff  '), { already: false });
  assert.deepEqual(seen[0].body, { reason: 'IMPERSONATION', note: 'pretends to be staff' });
  // Control: the same picture again is the server's `already`.
  assert.deepEqual(await krtu.reportAvatar('pw_other_player', 'SPAM'), { already: true });
  assert.deepEqual(seen[1].body, { reason: 'SPAM' });
  for (const [subject, reason, note] of [['', 'SPAM', undefined], ['pw_other_player', 'RUDE', undefined], ['pw_other_player', 'HATE', 'x'.repeat(301)]] as const) {
    await assert.rejects(krtu.reportAvatar(subject, reason as 'SPAM', note), (e: unknown) => isKrtuworksError(e) && e.code === 'invalid_request');
  }
  assert.equal(seen.length, 2);
  await krtu.shutdown();
});

test("a report carries only its own player's events and log lines; control: the player's own stay", async () => {
  const server = new FakeServer();
  configRoute(server);
  const reports = new Map<string, { id: string; body: any; shot: string | null }>();
  bugRoutes(server, reports);
  const store = memoryStore();
  const krtu = await started(server, { store });
  await krtu.signInAsGuest(TERMS);
  await krtu.ready();
  krtu.track('screen_view', { screen: 'a-menu' });
  krtu.log('a line');
  const a = await krtu.reportBug({ category: 'OTHER', description: 'from A' });
  await krtu.signOut();
  krtu.log('between players');
  // Another person on the same device: a new device key, a new guest.
  await store.delete('krtu:buried.test.web:deviceKey');
  guestRoutes(server, 'pw_other_bbbbbbbbbbbb');
  await krtu.signInAsGuest(TERMS);
  await krtu.ready();
  krtu.track('screen_view', { screen: 'b-menu' });
  krtu.log('b line');
  const b = await krtu.reportBug({ category: 'OTHER', description: 'from B' });
  await krtu.flush();
  const forA = reports.get(a.reportId)!.body;
  assert.deepEqual(forA.events.map((e: any) => e.type), ['screen_view'], "A's report keeps A's event");
  assert.match(forA.log, /a line/);
  const forB = reports.get(b.reportId)!.body;
  assert.deepEqual(forB.events.map((e: any) => e.data.screen), ['b-menu'], "B's report has no event of A");
  assert.doesNotMatch(forB.log, /a line/);
  assert.match(forB.log, /between players\n.*b line$/, 'what the app did with nobody signed in goes to the first player, as the queues do');
  await krtu.shutdown();
});

test('what the SDK adds to a report is cut by bytes: multi-byte text stays under the server limit with the newest part kept; control: ASCII is cut as before', async () => {
  const LIMIT = 262_144;
  const opts = resolveOptions(options(new FakeServer()));
  const cjk = '漢'.repeat(1700);
  const events = Array.from({ length: 50 }, (_, i) => ({ type: 'screen_view', at: String(i), data: { text: cjk } }));
  const log = Array.from({ length: 33 }, (_, i) => `${i} ${'字'.repeat(990)}`).join('\n');
  const body = reportBody({ category: 'OTHER', description: '長'.repeat(4000) }, { reportId: 'r1', opts, level: null, fps: null, events, log }) as any;
  assert.ok(new TextEncoder().encode(JSON.stringify(body)).length < LIMIT - 10_000, 'room left under the 256 KiB body limit');
  assert.equal(body.events.at(-1).at, '49', 'the newest event stays');
  assert.ok(body.events.length < 50);
  const lines: string[] = body.log.split('\n');
  assert.ok(lines.length < 33 && lines.every((l) => /^\d+ 字{990}$/.test(l)), 'whole lines, from the oldest cut');
  assert.ok(lines.at(-1)!.startsWith('32 '), 'the newest log line stays');
  // control: ASCII within the character budgets is not cut by the byte budgets
  const ascii = Array.from({ length: 50 }, (_, i) => ({ type: 'screen_view', at: String(i), data: { screen: 's'.repeat(1790) } }));
  const plain = reportBody({ category: 'OTHER', description: 'x' }, { reportId: 'r1', opts, level: null, fps: null, events: ascii, log: 'l'.repeat(32_768) }) as any;
  assert.equal(plain.events.length, 48);
  assert.equal(plain.log.length, 32_768);
});

test('a report of multi-byte events and log is taken by a server that refuses a body over 256 KiB (control: an ASCII one too)', async () => {
  for (const text of ['漢', 'x']) {
    const server = new FakeServer();
    configRoute(server);
    const reports = new Map<string, { id: string; body: any; shot: string | null }>();
    bugRoutes(server, reports);
    const keep = server['routes'].get('POST /v1/me/bug-reports')!;
    server.on('POST', '/v1/me/bug-reports', (call) => (call.raw.length > 262_144 ? { status: 413, json: { error: { code: 'payload_too_large', message: 'big' } } } : keep(call)));
    const krtu = await started(server);
    await krtu.signInAsGuest(TERMS);
    await krtu.ready();
    for (let i = 0; i < 50; i += 1) krtu.track('screen_view', { text: text.repeat(1700), i });
    for (let i = 0; i < 33; i += 1) krtu.log(text.repeat(990));
    await krtu.reportBug({ category: 'OTHER', description: text.repeat(4000) });
    const out = await krtu.flush();
    assert.deepEqual(out.bugs.dropped, [], `kept, not refused for good (${text})`);
    assert.equal(out.bugs.sent, 1);
    assert.equal(reports.size, 1);
    await krtu.shutdown();
  }
});

test("a fix read while the player changes is not told to the next player, and stays to tell the first one when they are back (control: with nothing in between it is told)", async () => {
  const A = 'pw_guest_aaaaaaaaaaaa';
  const B = 'pw_acct_bbbbbbbbbbbb';
  const subjectOf = (authorization: string | null): unknown => JSON.parse(Buffer.from((authorization ?? '').split('.')[1] ?? '', 'base64url').toString() || '{}').sub;
  for (const order of ['other', 'alone'] as const) {
    const server = new FakeServer();
    configRoute(server);
    bugRoutes(server, new Map());
    server.on('POST', '/oidc/token/revocation', () => ({ status: 200 }));
    let resolved = false;
    server.on('GET', '/v1/me/bug-reports', (call) => {
      const reports = subjectOf(call.headers.get('authorization')) === A ? [view('bug_a1', resolved ? 'RESOLVED' : 'NEW', resolved ? '1.0.1' : null)] : [];
      return { json: { reports, serverTime: new Date().toISOString() } };
    });
    // The read of A's "already told" record is held once.
    const inner = memoryStore();
    let hold = false;
    let held = 0;
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    const store = {
      ...inner,
      async get<T>(key: string): Promise<T | undefined> {
        const value = await inner.get<T>(key);
        if (hold && key.endsWith(`:bugsFixed:${A}`)) {
          hold = false;
          held += 1;
          await released;
        }
        return value;
      },
    };
    const krtu = await started(server, { store });
    await krtu.signInAsGuest(TERMS);
    await krtu.ready();
    await krtu.myBugReports();
    const told: Array<{ id: string; player: string | undefined }> = [];
    krtu.onBugFixed((r) => told.push({ id: r.id, player: krtu.player?.subject }));
    resolved = true;
    hold = true;
    const late = krtu.myBugReports().then(() => 'answered', (e) => (isKrtuworksError(e) ? e.code : 'failed'));
    while (held === 0) await new Promise((r) => setTimeout(r, 5));
    if (order === 'other') {
      await krtu.signOut();
      const guestTokens = server['routes'].get('POST /oidc/token')!;
      const q = new URL(await krtu.signInUrl()).searchParams;
      server.on('POST', '/oidc/token', () => ({ json: tokenAnswer(B, { nonce: q.get('nonce') }) }));
      await krtu.completeSignIn(`https://play.example/callback?code=c&state=${q.get('state')}`);
      await krtu.ready();
      // The token answer goes back to the guest's, for A's return below.
      server.on('POST', '/oidc/token', guestTokens);
    }
    release();
    const outcome = await late;
    if (order === 'alone') {
      assert.equal(outcome, 'answered');
      assert.deepEqual(told, [{ id: 'bug_a1', player: A }], 'alone: told to A');
    } else {
      assert.equal(outcome, 'context_changed', "other: A's reports are not handed over while B plays");
      assert.deepEqual(told, [], 'other: nothing told while B plays');
      await krtu.signOut();
      await krtu.signInAsGuest(TERMS);
      await krtu.ready();
      await krtu.myBugReports();
      assert.deepEqual(told, [{ id: 'bug_a1', player: A }], 'other: told to A once A is back');
    }
    await krtu.shutdown();
  }
});

test('two looks at the reports at once tell a fix once, in one tab and across two tabs (control: two looks one after the other tell it once)', async () => {
  for (const how of ['together', 'two-tabs', 'one-after-the-other'] as const) {
    const server = new FakeServer();
    configRoute(server);
    bugRoutes(server, new Map());
    let list = [view('bug_a', 'NEW')];
    server.on('GET', '/v1/me/bug-reports', () => ({ json: { reports: list, serverTime: new Date().toISOString() } }));
    const store = memoryStore();
    const krtu = await started(server, { store });
    await krtu.signInAsGuest(TERMS);
    await krtu.ready();
    await krtu.myBugReports();
    const other = how === 'two-tabs' ? await Krtuworks.initialize(options(server, { store })) : krtu;
    await other.ready();
    const told: string[] = [];
    krtu.onBugFixed((r) => told.push(r.id));
    if (other !== krtu) other.onBugFixed((r) => told.push(r.id));
    list = [view('bug_a', 'RESOLVED', '1.0.1')];
    if (how === 'one-after-the-other') {
      await krtu.myBugReports();
      await krtu.myBugReports();
    } else {
      await Promise.all([krtu.myBugReports(), other.myBugReports()]);
    }
    assert.deepEqual(told, ['bug_a'], `${how}: told once`);
    await krtu.shutdown();
    if (other !== krtu) await other.shutdown();
  }
});

test('a report the server refuses with an error of its own does not block the ones behind it, and is given up only after the server kept taking others (control: a server that is down gives nothing up)', async () => {
  const server = new FakeServer();
  configRoute(server);
  const reports = new Map<string, { id: string; body: any; shot: string | null }>();
  bugRoutes(server, reports);
  const take = server['routes'].get('POST /v1/me/bug-reports')!;
  let down = false;
  server.on('POST', '/v1/me/bug-reports', async (call) => {
    if (down || call.json.description === 'poison') return { status: 500, json: { error: { code: 'internal_error', message: 'x' } } };
    return take(call);
  });
  const krtu = await started(server);
  await krtu.signInAsGuest(TERMS);
  await krtu.ready();
  const bugs = (krtu as unknown as { p: { bugs: { resetBackoff(): void } } }).p.bugs;
  down = true;
  await krtu.reportBug({ category: 'TEXT', description: 'poison' });
  await krtu.reportBug({ category: 'TEXT', description: 'first' });
  await krtu.reportBug({ category: 'TEXT', description: 'second' });
  for (let i = 0; i < 8; i += 1) {
    bugs.resetBackoff();
    await krtu.flush();
  }
  assert.equal((await krtu.waiting()).bugReports, 3, 'a server that is down: nothing given up, however often');
  down = false;
  bugs.resetBackoff();
  const behind = await krtu.flush();
  assert.equal(behind.bugs.sent, 2, 'the two behind the refused one went');
  assert.deepEqual([...reports.values()].map((r) => r.body.description).sort(), ['first', 'second']);
  assert.equal((await krtu.waiting()).bugReports, 1, 'the refused one still waits');
  assert.equal(behind.bugs.dropped.length, 0);
  bugs.resetBackoff();
  const last = await krtu.flush();
  assert.deepEqual(last.bugs.dropped.map((d) => d.code), ['internal_error'], 'refused again after the server took others: given up');
  assert.equal((await krtu.waiting()).bugReports, 0);
  await krtu.shutdown();
});
