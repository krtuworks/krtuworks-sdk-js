import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Krtuworks } from '../src/client.js';
import { resolveOptions } from '../src/config.js';
import { CrashReports, crashBody, describeThrown, judgeLaunches, newlyFixedIssues, parseStack, type CrashIssueView } from '../src/crashes.js';
import { memoryStore, type KrtuStore } from '../src/store.js';
import { FakeServer, guestRoutes, options, type Reply } from './fakeServer.js';

const ORIGIN = 'https://game.example';

test('a stack is read top first from V8 and Gecko/WebKit lines; the page’s own files are the game’s, lines that name no place are left out', () => {
  const v8 = [
    'TypeError: x is undefined',
    '    at Player.dig (https://game.example/assets/main.js:120:7)',
    '    at async loop (https://game.example/assets/main.js:40:3)',
    '    at https://cdn.example/lib.js:1:200',
    '    at eval (eval at run (https://game.example/assets/main.js:9:1), <anonymous>:1:1)',
    '    at Array.forEach (<anonymous>)',
  ].join('\n');
  assert.deepEqual(parseStack(v8, ORIGIN), [
    { function: 'Player.dig', file: 'https://game.example/assets/main.js', line: 120, column: 7, inApp: true },
    { function: 'loop', file: 'https://game.example/assets/main.js', line: 40, column: 3, inApp: true },
    { file: 'https://cdn.example/lib.js', line: 1, column: 200, inApp: false },
    { function: 'eval', file: 'https://game.example/assets/main.js', line: 1, column: 1, inApp: true },
  ]);
  const gecko = 'dig@https://game.example/main.js:12:5\n@https://game.example/node_modules/x/y.js:3:1\nglobal code@https://game.example/main.js:1:1';
  assert.deepEqual(parseStack(gecko, ORIGIN).map((f) => [f.function, f.line, f.inApp]), [['dig', 12, true], [undefined, 3, false], ['global code', 1, true]]);
  assert.deepEqual(parseStack(undefined, ORIGIN), []);
  // Outside a browser: Node's own and node_modules are not the game's.
  assert.deepEqual(parseStack('Error\n    at f (/srv/game/a.js:1:1)\n    at g (node:internal/x:2:2)', null).map((f) => f.inApp), [true, false]);
});

test('a thrown value names its type and message: an Error its own, anything else what it was', () => {
  const e = describeThrown(new RangeError('too far'), ORIGIN);
  assert.equal(e.exceptionType, 'RangeError');
  assert.equal(e.message, 'too far');
  assert.deepEqual(describeThrown('boom', ORIGIN), { exceptionType: 'NonErrorThrown', message: 'boom', frames: [] });
  assert.deepEqual(describeThrown({ code: 7 }, ORIGIN).message, '{"code":7}');
  assert.equal(describeThrown(undefined, ORIGIN).exceptionType, 'NonErrorThrown');
});

const OPTS = resolveOptions({ config: { appId: 'app_aaaaaaaaaaaaaaaaaaaa', slug: 'buried', environments: { TEST: { clientId: 'buried.test.web' } } }, environment: 'TEST', platform: 'WEB', build: '1.0.0', device: { os: 'Windows', model: 'PC' } });

function body(statsOn: boolean, extra: Partial<Parameters<typeof crashBody>[0]> = {}) {
  return crashBody({
    reportId: '0193a2b4-1c2d-4e3f-8a9b-0c1d2e3f4a5b',
    kind: 'EXCEPTION',
    handled: false,
    fatal: false,
    exceptionType: 'TypeError',
    message: 'x is undefined',
    frames: [{ function: 'dig', file: 'https://game.example/main.js', line: 1, column: 2, inApp: true }],
    opts: OPTS,
    sessionId: 'ses_aaaaaaaaaaaaaaaaaaaa',
    occurredAt: '2026-12-01T10:00:00.000Z',
    memory: { usedMb: 100, availableMb: 900, lowMemory: false },
    statsOn,
    level: 'forest/1',
    position: { area: 'forest', x: 1, y: 2 },
    breadcrumbs: [{ at: '2026-12-01T09:59:00.000Z', type: 'screen_view' }],
    log: 'a line',
    ...extra,
  });
}

test('the crash itself always goes; what the player did and where only while their statistics are on (control: on, they go)', () => {
  const off = body(false);
  for (const key of ['exceptionType', 'message', 'frames', 'device', 'memory', 'build', 'platform', 'sessionId']) assert.ok(key in off, key);
  for (const key of ['level', 'position', 'breadcrumbs', 'log']) assert.ok(!(key in off), key);
  const on = body(true);
  assert.equal(on.level, 'forest/1');
  assert.deepEqual(on.position, { area: 'forest', x: 1, y: 2 });
  assert.equal((on.breadcrumbs as unknown[]).length, 1);
  assert.equal(on.log, 'a line');
});

test('a report fits the server: the newest breadcrumbs and log lines, the top frames; an exception naming nothing still says something', () => {
  const crumbs = Array.from({ length: 300 }, (_, i) => ({ at: 'x', type: 't', data: { text: '界'.repeat(300), i } }));
  const frames = Array.from({ length: 400 }, (_, i) => ({ function: `f${i}`.padEnd(400, 'x'), file: 'https://game.example/a.js', line: i, column: 1 }));
  const big = body(true, { breadcrumbs: crumbs, frames, log: Array.from({ length: 5000 }, (_, i) => `line ${i} 界界界界`).join('\n') });
  const enc = (v: unknown) => new TextEncoder().encode(JSON.stringify(v)).length;
  assert.ok((big.breadcrumbs as unknown[]).length <= 100 && enc(big.breadcrumbs) <= 60_000);
  assert.equal(((big.breadcrumbs as Array<{ data: { i: number } }>).at(-1)!).data.i, 299, 'the newest stays');
  assert.ok(enc(big.frames) <= 80_000 && ((big.frames as Array<{ line: number }>)[0]).line === 0, 'the top stays');
  assert.ok(new TextEncoder().encode(big.log as string).length <= 60_000 && (big.log as string).endsWith('line 4999 界界界界'));
  assert.ok(enc(big) < 256 * 1024);
  assert.equal(body(true, { exceptionType: null, message: null, frames: [] }).message, 'Unknown error');
  assert.ok(!('message' in body(true, { kind: 'HANG', exceptionType: null, message: null, frames: [] })), 'a hang needs none');
});

function issue(id: string, status: string): CrashIssueView {
  return { id, title: 't', status, fixedIn: status === 'RESOLVED' ? '1.1.0' : null, fixedAt: null, lastReportedAt: '2026-12-01T00:00:00Z' };
}

test("a fix is told once; the first look of a player on this device tells nothing it already had (control: a later fix is told)", () => {
  const first = newlyFixedIssues([issue('a', 'RESOLVED'), issue('b', 'NEW')], undefined);
  assert.deepEqual(first.fixed, []);
  const second = newlyFixedIssues([issue('a', 'RESOLVED'), issue('b', 'RESOLVED')], first.state);
  assert.deepEqual(second.fixed.map((i) => i.id), ['b']);
  assert.deepEqual(newlyFixedIssues([issue('b', 'RESOLVED')], second.state).fixed, []);
});

function launch(id: string, startedAt: number, beatAt: number, foreground: boolean, heap: number | null = null) {
  return { id, owner: 'anon', build: '1.0.0', sessionId: null, startedAt, beatAt, foreground, heap, usedMb: heap === null ? null : 100, availableMb: heap === null ? null : 5 };
}

test('earlier launches: one still beating is alive, one gone in the background is no crash, one gone in front is; out of memory only at the heap limit; two early ends in a row are a loop', () => {
  const now = 10_000_000;
  const j = judgeLaunches(
    [launch('alive', now - 60_000, now - 5_000, true), launch('back', now - 600_000, now - 500_000, false), launch('front', now - 400_000, now - 300_000, true), launch('oom', now - 200_000, now - 100_000, true, 0.95)],
    now,
    [],
  );
  assert.deepEqual(j.dead.map((l) => l.id), ['back', 'front', 'oom']);
  assert.deepEqual(j.crashed.map((l) => l.id), ['front', 'oom']);
  assert.deepEqual(j.oom.map((l) => l.id), ['oom']);
  assert.equal(j.crashLoop, false, 'they ran past their first seconds');
  const early = judgeLaunches([launch('e2', now - 100_000, now - 90_000, true)], now, [now - 200_000]);
  assert.equal(early.crashLoop, true);
  // Control: a long launch between the early ends breaks the loop; old ends fall out of the window.
  assert.equal(judgeLaunches([launch('long', now - 900_000, now - 100_000, true)], now, [now - 200_000]).crashLoop, false);
  assert.equal(judgeLaunches([launch('e3', now - 100_000, now - 90_000, true)], now, [now - 3_600_000]).crashLoop, false);
});

// ── With a fake server ─────────────────────────────────────────────────────

interface Kept {
  id: string;
  body: any;
  screenshot: string | null;
  replay: number | null;
}

function crashRoutes(server: FakeServer, kept: Map<string, Kept>, wants: { screenshot: boolean; replay: boolean }, crash: Record<string, unknown> = {}, answer: (() => Reply | null) = () => null) {
  server.on('GET', '/v1/apps/buried/config', () => ({
    json: { appId: 'app_x', environment: 'TEST', platform: 'WEB', version: '1.0', config: {}, switches: [], crash: { media: true, framesPerSecond: 2, hangSeconds: 5, ...crash }, serverTime: new Date().toISOString() },
    headers: { etag: '"v1"' },
  }));
  server.on('GET', '/v1/me/telemetry-opt-out', () => ({ json: { optedOut: false, updatedAt: null } }));
  server.on('POST', '/v1/events', (call) => ({ json: { batchId: call.json?.batchId, accepted: [], duplicate: [], rejected: [], retry: [], telemetry: true } }));
  let seq = 0;
  server.on('POST', '/v1/me/crashes', (call) => {
    const forced = answer();
    if (forced) return forced;
    const known = kept.get(call.json.reportId);
    const k = known ?? { id: `crr_${String((seq += 1)).padStart(20, 'a')}`, body: call.json, screenshot: null, replay: null };
    kept.set(call.json.reportId, k);
    return { status: known ? 200 : 201, json: { created: !known, report: { id: k.id, issue: { id: 'crs_aaaaaaaaaaaaaaaaaaaa', status: 'NEW', fixedIn: null }, wants: { ...wants, dump: false } } } };
  });
  server.onPrefix('PUT', '/v1/me/crashes/', (call) => {
    const k = [...kept.values()].find((x) => call.path.includes(x.id))!;
    if (call.path.endsWith('/screenshot')) k.screenshot = call.headers.get('content-type');
    else k.replay = call.json.frames.length;
    return { json: { reportId: k.id } };
  });
}

/** A canvas and the 2D canvas the SDK scales it into (Node has none). */
function fakeCanvas(): () => { width: number; height: number } {
  (globalThis as any).OffscreenCanvas = class {
    constructor(public width: number, public height: number) {}
    getContext() {
      return { drawImage() {} };
    }
    async convertToBlob(o: { type: string }) {
      return new Blob([new Uint8Array([0x52, 0x49, 0x46, 0x46, 1, 2, 3])], { type: o.type });
    }
  };
  return () => ({ width: 1280, height: 720 });
}

async function started(server: FakeServer, extra: Record<string, unknown> = {}, store: KrtuStore = memoryStore()) {
  guestRoutes(server);
  const krtu = await Krtuworks.initialize(options(server, { store, ...extra }));
  await krtu.refreshConfig();
  await krtu.signInAsGuest({ birthDate: '2000-01-01', acceptedTerms: 'TERMS:v1 PRIVACY:v2' });
  await krtu.ready();
  return krtu;
}

test('a crash waits on the device and goes; a lost answer sends the same report again; the same crash within a minute is one report (control: another crash goes)', async () => {
  const server = new FakeServer();
  const kept = new Map<string, Kept>();
  crashRoutes(server, kept, { screenshot: false, replay: false });
  const krtu = await started(server);
  try {
    krtu.track('screen_view', { screen: 'menu' });
    // The same throw in a loop: one place, one message.
    const thrown = () => new TypeError('x is undefined');
    const made = await krtu.reportCrash(thrown());
    assert.ok(made);
    assert.equal(await krtu.reportCrash(thrown()), null, 'the same crash again');
    assert.ok(await krtu.reportCrash(new RangeError('other')), 'another crash');
    // Injected: the server keeps the first report, its answer is lost on the way.
    server.offline.add('/v1/me/crashes');
    const lost = await krtu.flush();
    assert.equal(lost.crashes.stoppedBy, 'network_error');
    server.offline.delete('/v1/me/crashes');
    (krtu as unknown as { p: { crashes: { resetBackoff(): void } } }).p.crashes.resetBackoff();
    const sent = await krtu.flush();
    assert.equal(sent.crashes.sent, 2);
    const posted = server.calls.filter((c) => c.path === '/v1/me/crashes' && c.method === 'POST').map((c) => c.json);
    assert.deepEqual(posted[1], posted[0], 'the lost one went again exactly as made');
    const first = kept.get(made.reportId)!.body;
    assert.equal(first.handled, true);
    assert.equal(first.exceptionType, 'TypeError');
    assert.equal(first.breadcrumbs[0].type, 'screen_view', 'statistics are on: the last events go');
  } finally {
    await krtu.shutdown();
  }
});

test('the picture and the frames go only when the report asks for them (control: asked, they go), and only while statistics are on', async () => {
  const canvas = fakeCanvas();
  for (const wants of [{ screenshot: true, replay: true }, { screenshot: false, replay: false }]) {
    const server = new FakeServer();
    const kept = new Map<string, Kept>();
    crashRoutes(server, kept, wants);
    const krtu = await started(server, { crashCanvas: canvas });
    try {
      await new Promise((r) => setTimeout(r, 1200));
      const made = await krtu.reportCrash(new Error('with pictures'));
      await krtu.flush();
      const k = kept.get(made!.reportId)!;
      if (wants.screenshot) {
        assert.equal(k.screenshot, 'image/webp');
        assert.ok(k.replay !== null && k.replay >= 1, 'the frames before the crash');
      } else {
        assert.equal(k.screenshot, null);
        assert.equal(k.replay, null);
        assert.equal(server.calls.filter((c) => c.method === 'PUT').length, 0);
      }
    } finally {
      await krtu.shutdown();
    }
  }
  // Statistics off: the crash goes without what the player did, and no frames are taken.
  const server = new FakeServer();
  const kept = new Map<string, Kept>();
  crashRoutes(server, kept, { screenshot: true, replay: true });
  const krtu = await started(server, { crashCanvas: canvas });
  try {
    server.on('PUT', '/v1/me/telemetry-opt-out', () => ({ json: { optedOut: true } }));
    await krtu.setTelemetryOptOut(true);
    krtu.track('screen_view', { screen: 'menu' });
    await new Promise((r) => setTimeout(r, 1200));
    const made = await krtu.reportCrash(new Error('quiet'));
    await krtu.flush();
    const k = kept.get(made!.reportId)!;
    assert.ok(!('breadcrumbs' in k.body) && !('level' in k.body));
    assert.equal(k.screenshot, null, 'nothing kept to send even if asked');
    assert.equal(k.replay, null);
  } finally {
    await krtu.shutdown();
  }
});

test('the crashReports module off: nothing is made (control: on, it is); a report refused for good is dropped, one that cannot go now waits', async () => {
  const server = new FakeServer();
  const kept = new Map<string, Kept>();
  let refuse: Reply | null = null;
  crashRoutes(server, kept, { screenshot: false, replay: false }, {}, () => refuse);
  const krtu = await started(server);
  try {
    server.on('GET', '/v1/apps/buried/config', () => ({ json: { appId: 'app_x', environment: 'TEST', platform: 'WEB', version: '2.0', config: { modules: { crashReports: false } }, switches: [], serverTime: new Date().toISOString() }, headers: { etag: '"v2"' } }));
    await krtu.refreshConfig();
    assert.equal(await krtu.reportCrash(new Error('off')), null);
    assert.equal((await krtu.waiting()).crashReports, 0);
    crashRoutes(server, kept, { screenshot: false, replay: false }, {}, () => refuse);
    await krtu.refreshConfig();
    refuse = { status: 503, json: { error: { code: 'unavailable', message: 'x' } } };
    await krtu.reportCrash(new Error('waits'));
    const waits = await krtu.flush();
    assert.equal(waits.crashes.stoppedBy, 'unavailable');
    assert.equal((await krtu.waiting()).crashReports, 1);
    refuse = { status: 400, json: { error: { code: 'invalid_request', message: 'never' } } };
    (krtu as unknown as { p: { crashes: { resetBackoff(): void } } }).p.crashes.resetBackoff();
    const dropped = await krtu.flush();
    assert.deepEqual(dropped.crashes.dropped.map((d) => [d.code, d.part]), [['invalid_request', 'report']]);
    assert.equal((await krtu.waiting()).crashReports, 0);
  } finally {
    await krtu.shutdown();
  }
});

test('a launch that ended in front of the player is told at the next launch; at the heap limit it is reported out of memory; a clean end tells nothing (control)', async () => {
  const store = memoryStore();
  const now = Date.now();
  // Injected: two earlier launches that are over, as this device's store keeps them.
  await store.set('krtu:buried.test.web:launch:old-oom', launch('old-oom', now - 400_000, now - 300_000, true, 0.97));
  await store.set('krtu:buried.test.web:launch:old-back', launch('old-back', now - 200_000, now - 100_000, false, 0.99));
  const server = new FakeServer();
  const kept = new Map<string, Kept>();
  crashRoutes(server, kept, { screenshot: false, replay: false });
  const krtu = await started(server, {}, store);
  try {
    const last = krtu.crashedLastTime!;
    assert.ok(last && last.reportId && !last.crashLoop);
    await krtu.flush();
    const oom = kept.get(last.reportId!)!.body;
    assert.deepEqual([oom.kind, oom.fatal, oom.handled, oom.memory.lowMemory], ['OOM', true, false, true]);
    assert.equal(kept.size, 1, 'the one gone in the background is no crash');
    assert.deepEqual(await store.keys('krtu:buried.test.web:launch:old'), [], 'judged once');
  } finally {
    await krtu.shutdown();
  }
  // Control: after a clean end the next launch tells nothing.
  const next = new FakeServer();
  crashRoutes(next, new Map(), { screenshot: false, replay: false });
  const again = await started(next, {}, store);
  try {
    assert.equal(again.crashedLastTime, null);
  } finally {
    await again.shutdown();
  }
});

test("a fixed crash is told once to the game when it looks; never to no one", async () => {
  const server = new FakeServer();
  const kept = new Map<string, Kept>();
  crashRoutes(server, kept, { screenshot: false, replay: false });
  let issues = [issue('crs_a', 'NEW')];
  server.on('GET', '/v1/me/crashes', () => ({ json: { issues, serverTime: new Date().toISOString() } }));
  const krtu = await started(server);
  try {
    await krtu.reportCrash(new Error('here'));
    const told: string[] = [];
    issues = [issue('crs_a', 'RESOLVED')];
    // No listener: the fix waits for the next look.
    await krtu.myCrashes();
    krtu.onCrashFixed((i) => told.push(i.id));
    await krtu.myCrashes();
    await krtu.myCrashes();
    assert.deepEqual(told, ['crs_a']);
  } finally {
    await krtu.shutdown();
  }
});

// ── Review fixes: the report's player, its frames, the log's size, the fixed record ──

function bareReports(state: { owner: string; statsOn: boolean; session: string; level: string; turn?: number }, store: KrtuStore, api: unknown = {}) {
  const opts = resolveOptions({ config: { appId: 'app_aaaaaaaaaaaaaaaaaaaa', slug: 'buried', environments: { TEST: { clientId: 'buried.test.web' } } }, environment: 'TEST', platform: 'WEB', build: '1.0.0', crashCanvas: fakeCanvas() as never });
  return new CrashReports(
    opts, store, api as never,
    () => state.owner, () => state.turn ?? 0, () => (state.owner === 'anon' ? null : state.owner), () => state.session,
    () => true, () => state.statsOn, () => ({ media: true, framesPerSecond: 1, hangSeconds: 5 }), () => state.level,
  );
}

test("a report carries only its own player's frames: frames taken for A are never in B's report (control: A's report has them)", async () => {
  const state = { owner: 'pw_aaaaaaaaaaaa', statsOn: true, session: 'ses_aaaaaaaaaaaaaaaaaaaa', level: 'a' };
  const store = memoryStore();
  const reports = bareReports(state, store);
  (reports as any).capturer.replayEvery = 1000;
  await (reports as any).capturer.takeReplayFrame();
  const a = await reports.capture(new Error('of A'), { handled: true });
  state.owner = 'pw_bbbbbbbbbbbb';
  const b = await reports.capture(new Error('of B'), { handled: true });
  const kept = async (owner: string, id: string) => store.get<any>(`krtu:buried.test.web:crashes:${owner}:${id}`);
  assert.equal((await kept('pw_aaaaaaaaaaaa', a!.reportId)).replay.length, 1);
  assert.equal((await kept('pw_bbbbbbbbbbbb', b!.reportId)).replay, null);
});

test("the moment is read before any wait: a player who signs in while the report is kept lends it nothing (session, level, statistics choice)", async () => {
  const state = { owner: 'pw_aaaaaaaaaaaa', statsOn: false, session: 'ses_aaaaaaaaaaaaaaaaaaaa', level: 'level-A' };
  const inner = memoryStore();
  // Injected: B signs in while the device's store is asked how many reports wait.
  const store: KrtuStore = { ...inner, keys: async (prefix) => { const k = await inner.keys(prefix); Object.assign(state, { owner: 'pw_bbbbbbbbbbbb', statsOn: true, session: 'ses_bbbbbbbbbbbbbbbbbbbb', level: 'level-B' }); return k; }, get: inner.get, set: inner.set, delete: inner.delete };
  const reports = bareReports(state, store);
  reports.log('a line of A');
  const made = await reports.capture(new Error('of A'), { handled: true });
  const body = (await inner.get<any>(`krtu:buried.test.web:crashes:pw_aaaaaaaaaaaa:${made!.reportId}`)).body;
  assert.equal(body.sessionId, 'ses_aaaaaaaaaaaaaaaaaaaa');
  assert.ok(!('level' in body) && !('log' in body), "A's statistics are off: no level or log, B's choice does not open them");
  // Control: with A's statistics on, A's own level and log go.
  const state2 = { owner: 'pw_aaaaaaaaaaaa', statsOn: true, session: 'ses_aaaaaaaaaaaaaaaaaaaa', level: 'level-A' };
  const store2 = memoryStore();
  const reports2 = bareReports(state2, store2);
  reports2.log('a line of A');
  const made2 = await reports2.capture(new Error('of A again'), { handled: true });
  const body2 = (await store2.get<any>(`krtu:buried.test.web:crashes:pw_aaaaaaaaaaaa:${made2!.reportId}`)).body;
  assert.equal(body2.level, 'level-A');
  assert.match(body2.log, /a line of A/);
});

test('the log is fitted as the body carries it: characters that escape (a NUL is six bytes) cannot push a report past the server (control: plain text keeps its length)', () => {
  const nul = Array.from({ length: 2000 }, (_, i) => `line ${i} ${'\u0000'.repeat(25)}`).join('\n');
  const plain = Array.from({ length: 2000 }, (_, i) => `line ${i} ${'x'.repeat(25)}`).join('\n');
  const enc = (v: unknown) => new TextEncoder().encode(JSON.stringify(v)).length;
  const b1 = body(true, { log: nul });
  assert.ok(enc(b1.log) <= 60_000, String(enc(b1.log)));
  assert.ok(enc(b1) < 256 * 1024);
  const b2 = body(true, { log: plain });
  assert.ok(enc(b2.log) > 55_000 && enc(b2.log) <= 60_000);
});

test("a player whose launch ended in front of them hears of the fix without ever calling reportCrash (control: a launch gone in the background keeps no record)", async () => {
  const store = memoryStore();
  const now = Date.now();
  await store.set('krtu:buried.test.web:launch:front', { ...launch('front', now - 400_000, now - 300_000, true), owner: 'pw_aaaaaaaaaaaa' });
  await store.set('krtu:buried.test.web:launch:back', { ...launch('back', now - 400_000, now - 300_000, false), owner: 'pw_bbbbbbbbbbbb' });
  const issues = [issue('crs_a', 'RESOLVED')];
  const api = { player: async () => ({ json: { issues } }) };
  const state = { owner: 'pw_aaaaaaaaaaaa', statsOn: true, session: 'ses_aaaaaaaaaaaaaaaaaaaa', level: 'a' };
  const reports = bareReports(state, store, api);
  await reports.start();
  const told: string[] = [];
  reports.onFixed((i) => told.push(i.id));
  await reports.checkFixed();
  assert.deepEqual(told, ['crs_a'], 'the first look tells the fix');
  assert.equal(await store.get('krtu:buried.test.web:crashesFixed:pw_bbbbbbbbbbbb'), undefined);
  await reports.end();
});

test("a frame being made when another player signs in is nobody's: it never reaches their report (control: a frame made for the same player is kept)", async () => {
  const state = { owner: 'pw_aaaaaaaaaaaa', statsOn: true, session: 'ses_aaaaaaaaaaaaaaaaaaaa', level: 'a' };
  const store = memoryStore();
  const reports = bareReports(state, store);
  (reports as any).capturer.replayEvery = 1000;
  const making = (reports as any).capturer.takeReplayFrame();
  state.owner = 'pw_bbbbbbbbbbbb';
  await making;
  const b = await reports.capture(new Error('of B'), { handled: true });
  assert.equal((await store.get<any>(`krtu:buried.test.web:crashes:pw_bbbbbbbbbbbb:${b!.reportId}`)).replay, null, "A's frame is not in B's report");
  await (reports as any).capturer.takeReplayFrame();
  const b2 = await reports.capture(new Error('of B again'), { handled: true });
  assert.equal((await store.get<any>(`krtu:buried.test.web:crashes:pw_bbbbbbbbbbbb:${b2!.reportId}`)).replay.length, 1, 'control: B\'s own frame goes');
});

test("a frame made while another player came and went (A to B to A) is dropped: the canvas may have shown B (control: an untouched frame stays)", async () => {
  const state = { owner: 'pw_aaaaaaaaaaaa', statsOn: true, session: 'ses_aaaaaaaaaaaaaaaaaaaa', level: 'a', turn: 0 };
  const store = memoryStore();
  const reports = bareReports(state, store);
  (reports as any).capturer.replayEvery = 1000;
  const making = (reports as any).capturer.takeReplayFrame();
  // B signs in before the frame is drawn and A comes back before it is encoded: the same owner, two changes.
  state.turn += 2;
  await making;
  const a = await reports.capture(new Error('after A to B to A'), { handled: true });
  assert.equal((await store.get<any>(`krtu:buried.test.web:crashes:pw_aaaaaaaaaaaa:${a!.reportId}`)).replay, null);
  await (reports as any).capturer.takeReplayFrame();
  const control = await reports.capture(new Error('untouched'), { handled: true });
  assert.equal((await store.get<any>(`krtu:buried.test.web:crashes:pw_aaaaaaaaaaaa:${control!.reportId}`)).replay.length, 1);
});

test('the ring keeps the last 15 seconds: after ten minutes in the background a crash carries no frames of before (control: a frame 5 s old goes)', async () => {
  const realNow = Date.now;
  let now = Date.UTC(2026, 11, 2, 10, 0, 0);
  Date.now = () => now;
  try {
    const state = { owner: 'pw_aaaaaaaaaaaa', statsOn: true, session: 'ses_aaaaaaaaaaaaaaaaaaaa', level: 'a' };
    const store = memoryStore();
    const reports = bareReports(state, store);
    (reports as any).capturer.replayEvery = 1000;
    await (reports as any).capturer.takeReplayFrame();
    now += 600_000;
    const late = await reports.capture(new Error('ten minutes later'), { handled: true });
    assert.equal((await store.get<any>(`krtu:buried.test.web:crashes:pw_aaaaaaaaaaaa:${late!.reportId}`)).replay, null);
    await (reports as any).capturer.takeReplayFrame();
    now += 5_000;
    const soon = await reports.capture(new Error('five seconds later'), { handled: true });
    assert.equal((await store.get<any>(`krtu:buried.test.web:crashes:pw_aaaaaaaaaaaa:${soon!.reportId}`)).replay.length, 1);
  } finally {
    Date.now = realNow;
  }
});

test("a frame's time is when the canvas was copied: an encoding that ends ten minutes later is too old for the ring (control: one that ends 2 s later is kept, stamped with the copy's time)", async () => {
  const realNow = Date.now;
  const realCanvas = (globalThis as any).OffscreenCanvas;
  let now = Date.UTC(2026, 11, 2, 10, 0, 0);
  Date.now = () => now;
  try {
    const state = { owner: 'pw_aaaaaaaaaaaa', statsOn: true, session: 'ses_aaaaaaaaaaaaaaaaaaaa', level: 'a' };
    const store = memoryStore();
    const reports = bareReports(state, store);
    (reports as any).capturer.replayEvery = 1000;
    // The next encoding waits until the test lets it go, the clock moving meanwhile.
    let held: Promise<void> | null = null;
    const holdNext = (): (() => void) => {
      let release: () => void = () => undefined;
      held = new Promise<void>((r) => (release = r));
      return release;
    };
    (globalThis as any).OffscreenCanvas = class {
      constructor(public width: number, public height: number) {}
      getContext() {
        return { drawImage() {} };
      }
      async convertToBlob(o: { type: string }) {
        const wait = held;
        held = null;
        if (wait) await wait;
        return new Blob([new Uint8Array([0x52, 0x49, 0x46, 0x46, 1, 2, 3])], { type: o.type });
      }
    };
    const kept = (id: string) => store.get<any>(`krtu:buried.test.web:crashes:pw_aaaaaaaaaaaa:${id}`);
    let release = holdNext();
    const slow = (reports as any).capturer.takeReplayFrame();
    await new Promise((r) => setImmediate(r));
    now += 600_000;
    release();
    await slow;
    const late = await reports.capture(new Error('after a slow encoding'), { handled: true });
    assert.equal((await kept(late!.reportId)).replay, null);

    const copiedAt = now;
    release = holdNext();
    const quick = (reports as any).capturer.takeReplayFrame();
    await new Promise((r) => setImmediate(r));
    now += 2_000;
    release();
    await quick;
    const soon = await reports.capture(new Error('after a quick encoding'), { handled: true });
    const frames = (await kept(soon!.reportId)).replay;
    assert.equal(frames.length, 1);
    assert.equal(frames[0].at, new Date(copiedAt).toISOString());
  } finally {
    Date.now = realNow;
    (globalThis as any).OffscreenCanvas = realCanvas;
  }
});

test('a launch record without a heartbeat time is over and judged (control: one still beating is alive)', () => {
  const now = 10_000_000;
  const broken = { ...launch('broken', now - 400_000, now - 300_000, false), beatAt: undefined } as unknown as ReturnType<typeof launch>;
  const j = judgeLaunches([launch('alive', now - 60_000, now - 5_000, true), broken], now, []);
  assert.deepEqual(j.dead.map((l) => l.id), ['broken']);
});

test('a relaunch within 30 seconds of a crash is told of it later in the same run, marked late, and its out-of-memory report is made then (control: one judged at the start is not late, a clean end tells nothing)', async () => {
  const store = memoryStore();
  const now = Date.now();
  // Seen alive 28 s ago: still looks alive when this launch starts, and is over 3 s into it.
  await store.set('krtu:buried.test.web:launch:fresh', launch('fresh', now - 60_000, now - 28_000, true, 0.97));
  // Control: gone for good long ago, judged at the start.
  await store.set('krtu:buried.test.web:launch:long-gone', launch('long-gone', now - 900_000, now - 800_000, true));
  const server = new FakeServer();
  const kept = new Map<string, Kept>();
  crashRoutes(server, kept, { screenshot: false, replay: false });
  const krtu = await started(server, {}, store);
  try {
    const told: Array<{ late: boolean; reportId: string | null }> = [];
    (krtu as unknown as { p: { crashes: { onCrashedLastTime(l: (c: { late: boolean; reportId: string | null }) => void): void } } }).p.crashes.onCrashedLastTime((c) => told.push(c));
    assert.deepEqual(told.map((t) => t.late), [false], 'the one judged at the start comes at once');
    const first = krtu.crashedLastTime!;
    assert.equal(first.late, false);
    assert.equal(kept.size, 0);
    await new Promise((resolve) => setTimeout(resolve, 5_200));
    assert.deepEqual(told.map((t) => t.late), [false, true]);
    assert.ok(told[1]!.reportId, 'the late one was reported');
    assert.equal(krtu.crashedLastTime, first, 'what the start knew stays what the property says');
    await krtu.flush();
    assert.equal(kept.size, 1);
    assert.deepEqual([...kept.values()][0]!.body.kind, 'OOM');
    assert.deepEqual(await store.keys('krtu:buried.test.web:launch:fresh'), [], 'judged once');
  } finally {
    await krtu.shutdown();
  }
  const next = new FakeServer();
  crashRoutes(next, new Map(), { screenshot: false, replay: false });
  const again = await started(next, {}, store);
  try {
    assert.equal(again.crashedLastTime, null);
  } finally {
    await again.shutdown();
  }
});

test('a crash report the server refuses with an error of its own does not block the ones behind it, and is given up only after the server kept taking others (control: a server that is down gives nothing up)', async () => {
  const server = new FakeServer();
  const kept = new Map<string, Kept>();
  crashRoutes(server, kept, { screenshot: false, replay: false });
  const take = server['routes'].get('POST /v1/me/crashes')!;
  let down = false;
  server.on('POST', '/v1/me/crashes', async (call) => {
    if (down || call.json.message === 'poison') return { status: 500, json: { error: { code: 'internal_error', message: 'x' } } };
    return take(call);
  });
  const krtu = await started(server);
  try {
    const sender = (krtu as unknown as { p: { crashes: { resetBackoff(): void } } }).p.crashes;
    down = true;
    for (const message of ['poison', 'first', 'second']) await krtu.reportCrash(new Error(message));
    for (let i = 0; i < 8; i += 1) {
      sender.resetBackoff();
      await krtu.flush();
    }
    assert.equal((await krtu.waiting()).crashReports, 3, 'a server that is down: nothing given up, however often');
    down = false;
    sender.resetBackoff();
    const behind = await krtu.flush();
    assert.equal(behind.crashes.sent, 2, 'the two behind the refused one went');
    assert.equal((await krtu.waiting()).crashReports, 1);
    sender.resetBackoff();
    const last = await krtu.flush();
    assert.deepEqual(last.crashes.dropped.map((d) => [d.code, d.part]), [['internal_error', 'report']], 'refused again after the server took others: given up');
    assert.equal((await krtu.waiting()).crashReports, 0);
  } finally {
    await krtu.shutdown();
  }
});
