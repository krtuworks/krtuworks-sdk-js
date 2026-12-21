import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Krtuworks } from '../src/client.js';
import { KrtuworksUi, type UiHost } from '../src/ui/core.js';
import type { KrtuworksOptions } from '../src/config.js';
import { memoryStore, type KrtuStore } from '../src/store.js';
import { FakeServer, guestRoutes, options, tokenAnswer, type Call, type Reply } from './fakeServer.js';

const ID = (n: number): string => `ann_${String(n).padStart(20, '0')}`;
const TICKET = (n: number, account = 'a'): string => `v1.k1.${(account + String(n)).padEnd(43, 'x')}`;
const tick = (ms = 15): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const hour = 3_600_000;

interface Ann {
  n: number;
  title?: string;
  button?: { label: string; kind: 'url' | 'deeplink'; target: string } | null;
  inboxUntil?: string;
  buttonUntil?: string | null;
  read?: boolean;
  /** What `check` says about it (visible by default). */
  state?: string;
}

function raw(a: Ann, account = 'a'): Record<string, unknown> {
  const button = a.button === undefined ? { label: 'Open', kind: 'url', target: 'https://example.com/a' } : a.button;
  return {
    id: ID(a.n),
    title: a.title ?? `Title ${a.n}`,
    body: `Line one\nline two ${a.n}`,
    locale: 'en',
    image: null,
    button,
    priority: 0,
    startsAt: new Date(Date.now() - hour).toISOString(),
    endsAt: new Date(Date.now() + 24 * hour).toISOString(),
    inboxUntil: a.inboxUntil ?? new Date(Date.now() + 48 * hour).toISOString(),
    buttonUntil: a.buttonUntil === undefined ? (button ? new Date(Date.now() + 24 * hour).toISOString() : null) : a.buttonUntil,
    repeatHours: 24,
    ticket: TICKET(a.n, account),
  };
}

const settings = (version = 1, openRefreshSeconds = 50, offlineDays = 7) => ({ openRefreshSeconds, offlineDays, settingsVersion: version });

/** The server's four announcement endpoints, with switches for the cases. */
class AnnFake {
  anns: Ann[] = [{ n: 1 }, { n: 2 }];
  moduleOn = true;
  unread = 2;
  settingsVersion = 1;
  offlineDays = 7;
  openRefreshSeconds = 50;
  /** The popup answer waits for this (a held answer). */
  popupHold: Promise<void> | null = null;
  checkHold: Promise<void> | null = null;
  /** One gate per check call, in call order (answers can be let go in any order). */
  checkGates: Array<Promise<void>> = [];
  /** One gate per check call, waited after the answer was made (an answer held on the way, saying what was true when it was made). */
  checkLateGates: Array<Promise<void>> = [];
  /** One gate per popup call, waited after the answer was made. */
  popupLateGates: Array<Promise<void>> = [];
  /** One gate per inbox call, waited after the answer was made (an answer held on the way). */
  inboxGates: Array<Promise<void>> = [];
  checkMax = 10;
  eventsMax = 30;
  rateLimited = false;
  recentIgnored: string[] = [];
  /** Statuses by announcement number for events (ok otherwise). */
  eventStatus = new Map<number, string>();
  /** Every events request body, in order. */
  readonly sent: any[] = [];
  account = 'a';

  private off(): Reply {
    return { status: 403, json: { error: { code: 'module_disabled', message: 'off' } } };
  }

  install(server: FakeServer): this {
    server.on('POST', '/v1/me/announcements/popup', async (call) => {
      if (this.popupHold) await this.popupHold;
      if (!this.moduleOn) return this.off();
      const pages = this.anns.map((a) => raw(a, this.account));
      const answer = {
        pages,
        more: false,
        unreadCount: this.unread,
        nextChangeAt: null,
        eventsMax: this.eventsMax,
        recentMax: 1000,
        recentIgnored: this.recentIgnored,
        recentTruncated: false,
        ...settings(this.settingsVersion, this.openRefreshSeconds, this.offlineDays),
      };
      const revision = JSON.stringify({ ids: pages.map((p) => p.id), u: this.unread, i: this.recentIgnored }).length.toString(16) + pages.map((p) => p.id.slice(-2)).join('');
      if (call.json.knownRevision === revision) return { json: { unchanged: true, revision, serverTime: new Date().toISOString(), ...settings(this.settingsVersion, this.openRefreshSeconds, this.offlineDays) } };
      const late = this.popupLateGates.shift();
      if (late) await late;
      return { json: { revision, ...answer, serverTime: new Date().toISOString() } };
    });
    server.on('GET', '/v1/me/announcements/inbox', async (call) => {
      if (!this.moduleOn) return this.off();
      const items = this.anns.map((a) => ({ ...raw(a, this.account), read: a.read === true, closed: a.read === true, popupEnded: false }));
      const etag = `W/"${items.map((i) => `${i.id.slice(-2)}${i.read ? 'r' : 'u'}`).join('')}"`;
      const reply: Reply =
        call.headers.get('if-none-match') === etag
          ? { status: 304, headers: { etag } }
          : { json: { items, unreadCount: this.unread, ...settings(this.settingsVersion, this.openRefreshSeconds, this.offlineDays), serverTime: new Date().toISOString() }, headers: { etag } };
      const gate = this.inboxGates.shift();
      if (gate) await gate;
      return reply;
    });
    server.on('POST', '/v1/me/announcements/check', async (call) => {
      if (this.checkHold) await this.checkHold;
      const gate = this.checkGates.shift();
      if (gate) await gate;
      if (!this.moduleOn) return this.off();
      if (call.json.items.length > this.checkMax) return { status: 400, json: { error: { code: 'too_many_items', message: 'x' }, maxItems: this.checkMax } };
      const late = this.checkLateGates.shift();
      const reply: Reply = {
        json: {
          items: call.json.items.map((i: { id: string; surface: string }) => {
            const a = this.anns.find((x) => ID(x.n) === i.id);
            const state = a ? (a.state ?? 'visible') : 'withdrawn';
            return { id: i.id, surface: i.surface, state, item: state === 'visible' ? raw(a!, this.account) : null };
          }),
          ...settings(this.settingsVersion, this.openRefreshSeconds, this.offlineDays),
          serverTime: new Date().toISOString(),
        },
      };
      if (late) await late;
      return reply;
    });
    server.on('POST', '/v1/me/announcements/events', (call) => {
      if (this.rateLimited) return { status: 429, json: { error: { code: 'events_rate_limited', message: 'x' }, retryAfter: 30 } };
      if (call.json.events.length > this.eventsMax) return { status: 413, json: { error: { code: 'too_many_events', message: 'x' }, eventsMax: this.eventsMax } };
      this.sent.push(call.json);
      return {
        json: {
          accepted: call.json.events.length,
          results: call.json.events.map((e: any) => ({ entryId: e.entryId, id: e.id, type: e.type, status: this.eventStatus.get(Number(e.id.slice(4))) ?? 'ok' })),
          unreadCount: this.moduleOn ? this.unread : null,
        },
      };
    });
    return this;
  }

  events(): any[] {
    return this.sent.flatMap((b) => b.events);
  }
}

interface Setup {
  server: FakeServer;
  fake: AnnFake;
  krtu: Krtuworks;
  store: KrtuStore;
  config: Record<string, unknown>;
}

async function setup(
  extra: { config?: Record<string, unknown>; store?: KrtuStore; fake?: AnnFake; opts?: Partial<KrtuworksOptions>; optedOut?: boolean | null; ready?: boolean; routes?: (server: FakeServer) => void } = {},
): Promise<Setup> {
  const server = new FakeServer();
  guestRoutes(server);
  const config: Record<string, unknown> = extra.config ?? {};
  server.on('GET', '/v1/apps/buried/config', () => ({ json: { appId: 'app_x', environment: 'TEST', platform: 'WEB', version: '1.0', config, switches: [], serverTime: new Date().toISOString() } }));
  extra.routes?.(server);
  if (extra.optedOut !== null) server.on('GET', '/v1/me/telemetry-opt-out', () => ({ json: { optedOut: extra.optedOut ?? false, updatedAt: null, consentVersion: 4 } }));
  const fake = (extra.fake ?? new AnnFake()).install(server);
  const store = extra.store ?? memoryStore();
  const krtu = await Krtuworks.initialize(options(server, { store, locale: 'en', ...extra.opts }));
  await krtu.signInAsGuest({ birthDate: '2000-01-01', acceptedTerms: 'TERMS:v1 PRIVACY:v2' });
  if (extra.ready !== false) await krtu.ready();
  return { server, fake, krtu, store, config };
}

const popups = (server: FakeServer): Call[] => server.calls.filter((c) => c.path === '/v1/me/announcements/popup');

test('the launch read gives the window its pages with the platform and locale; a pause reads again with the record and shows only what was not a page in this launch', async () => {
  const { server, fake, krtu } = await setup();
  const first = await krtu.announcements.popup();
  assert.deepEqual(first.pages.map((p) => p.id), [ID(1), ID(2)]);
  assert.equal(first.pages[0]!.body, 'Line one\nline two 1');
  assert.equal(popups(server).length, 1);
  assert.equal(popups(server)[0]!.json.platform, 'WEB');
  assert.equal(popups(server)[0]!.json.locale, 'en');
  assert.deepEqual(popups(server)[0]!.json.recent, []);
  const screen = krtu.announcements.openWindow(first.pages);
  screen.close();
  await tick();
  fake.anns.push({ n: 3 });
  const again = await krtu.announcements.popup();
  // Control: the new announcement comes; the two already offered in this launch do not, though the server sent them.
  assert.deepEqual(again.pages.map((p) => p.id), [ID(3)]);
  const second = popups(server)[1]!.json;
  assert.deepEqual(second.recent.map((r: { id: string }) => r.id).sort(), [ID(1), ID(2)]);
  assert.ok(Number.isInteger(second.recent[0].at) && second.recent[0].at > 1_700_000_000);
  assert.equal(typeof second.knownRevision, 'string');
  await krtu.shutdown();
});

test('the launch read names the session the launch then opens with the same id (control: sessions off, no session is named)', async () => {
  const opened: string[] = [];
  const { server, krtu } = await setup({
    opts: { sessions: true },
    routes: (srv) =>
      srv.on('POST', '/v1/sessions', (call) => {
        opened.push(call.json.clientSessionId);
        return { json: { session: { id: 'ses_1', startedAt: new Date().toISOString() }, heartbeatSeconds: 60 } };
      }),
  });
  await krtu.announcements.popup();
  const named = popups(server)[0]!.json.session;
  assert.match(named, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.deepEqual(opened, [named]);
  await krtu.shutdown();
  const off = await setup();
  await off.krtu.announcements.popup();
  assert.equal(popups(off.server)[0]!.json.session, undefined);
  await off.krtu.shutdown();
});

test('a launch read slower than 3 seconds opens no window at the main menu; the next pause reads again and shows it (control: a quick one opens)', async () => {
  let release!: () => void;
  const fake = new AnnFake();
  fake.popupHold = new Promise((resolve) => (release = resolve));
  const { server, krtu } = await setup({ fake, ready: false });
  const started = Date.now();
  // The answer comes at 3.5 seconds, while the main menu's call still waits on it.
  setTimeout(() => {
    fake.popupHold = null;
    release();
  }, 3_500);
  const atMenu = await krtu.announcements.popup();
  assert.ok(Date.now() - started >= 2_500, 'waited for the rest of the 3 seconds');
  assert.ok(Date.now() - started < 3_400, 'did not wait for the late answer');
  assert.deepEqual(atMenu.pages, []);
  await tick(600);
  await krtu.ready();
  const atPause = await krtu.announcements.popup();
  assert.deepEqual(atPause.pages.map((p) => p.id), [ID(1), ID(2)]);
  assert.equal(popups(server).length, 2);
  await krtu.shutdown();
});

test('a gate screen comes first: maintenance, a required update or the build switched off give no window and no event (control: no gate, a window)', async () => {
  for (const config of [{ maintenance: { enabled: true, message: 'x' } }, { minVersion: '9.0.0' }]) {
    const { server, fake, krtu } = await setup({ config });
    await krtu.refreshConfig();
    const popup = await krtu.announcements.popup();
    assert.deepEqual(popup.pages, []);
    await krtu.flush();
    assert.equal(fake.events().length, 0);
    assert.ok(server.calls.length > 0);
    await krtu.shutdown();
  }
  const { krtu } = await setup({ config: {} });
  await krtu.refreshConfig();
  assert.equal((await krtu.announcements.popup()).pages.length, 2);
  await krtu.shutdown();
});

test('offline: no window from the copy; the inbox copy is stale, without what passed its own end or button end, and nothing once older than offlineDays (control: online it is fresh)', async () => {
  const fake = new AnnFake();
  fake.anns = [{ n: 1 }, { n: 2, inboxUntil: new Date(Date.now() + 2_000).toISOString() }, { n: 3, buttonUntil: new Date(Date.now() + 2_000).toISOString() }];
  fake.offlineDays = 1;
  fake.settingsVersion = 3;
  const { server, krtu, store } = await setup({ fake });
  const fresh = await krtu.announcements.inbox();
  assert.equal(fresh.stale, false);
  assert.equal(fresh.items.length, 3);
  assert.ok(fresh.items[2]!.button);
  await krtu.announcements.popup();
  for (const path of ['/v1/me/announcements/popup', '/v1/me/announcements/inbox']) server.offline.add(path);
  await tick(2_100);
  assert.deepEqual((await krtu.announcements.popup()).pages, []);
  const stale = await krtu.announcements.inbox();
  assert.equal(stale.stale, true);
  assert.deepEqual(stale.items.map((i) => i.id), [ID(1), ID(3)]);
  assert.equal(stale.items[1]!.button, null);
  assert.equal(krtu.announcements.settings.offlineDays, 1);
  // Two days on, the copy is too old to show.
  const key = (await store.keys('krtu:')).find((k) => /:announcements:pw_/.test(k) && !k.includes(':q:'))!;
  const copy = (await store.get<any>(key))!;
  copy.inbox.validatedAt -= 2 * 86_400_000;
  await store.set(key, copy);
  assert.deepEqual((await krtu.announcements.inbox()).items, []);
  await krtu.shutdown();
});

test('the inbox revalidates with its ETag: 304 keeps the copy fresh; opening one reads it, lowers the badge at once and queues an inbox seen', async () => {
  const { server, fake, krtu } = await setup();
  const told: number[] = [];
  krtu.announcements.onChanged((n) => told.push(n));
  const one = await krtu.announcements.inbox();
  assert.equal(one.unreadCount, 2);
  const two = await krtu.announcements.inbox();
  const calls = server.calls.filter((c) => c.path === '/v1/me/announcements/inbox');
  assert.equal(calls[0]!.headers.get('if-none-match'), null);
  assert.equal(calls[1]!.headers.get('if-none-match'), 'W/"01u02u"');
  assert.equal(two.stale, false);
  assert.equal(two.items.length, 2);
  const screen = krtu.announcements.openInbox(two.items);
  screen.show(ID(1));
  await tick();
  assert.equal(krtu.announcements.unreadCount, 1);
  assert.equal((await krtu.announcements.inbox()).items.length, 2);
  screen.dispose();
  fake.unread = 1;
  await krtu.flush();
  const seen = fake.events().filter((e) => e.type === 'seen');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].surface, 'inbox');
  assert.equal(seen[0].id, ID(1));
  assert.equal(seen[0].ticket, TICKET(1));
  assert.ok(told.includes(1));
  await krtu.shutdown();
});

test('the window: offered for every page, seen only for pages looked at, close only for those, with the seen impression and time', async () => {
  const fake = new AnnFake();
  fake.anns = [{ n: 1 }, { n: 2 }, { n: 3 }];
  const { krtu } = await setup({ fake });
  const popup = await krtu.announcements.popup();
  const screen = krtu.announcements.openWindow(popup.pages);
  screen.show(ID(2));
  screen.show(ID(2));
  screen.close();
  await tick();
  await krtu.flush();
  const events = fake.events();
  assert.deepEqual(events.filter((e) => e.type === 'offered').map((e) => e.id).sort(), [ID(1), ID(2), ID(3)]);
  const seen = events.filter((e) => e.type === 'seen');
  assert.deepEqual(seen.map((e) => e.id).sort(), [ID(1), ID(2)]);
  const closes = events.filter((e) => e.type === 'close');
  // Control: page 3 was never looked at, so it is not closed.
  assert.deepEqual(closes.map((e) => e.id).sort(), [ID(1), ID(2)]);
  for (const close of closes) {
    const view = seen.find((s) => s.id === close.id);
    assert.equal(close.impressionId, view.impressionId);
    assert.equal(close.seenAt, view.at);
    assert.equal(close.surface, 'popup');
  }
  assert.ok(events.every((e) => e.statsAllowed === true && e.consentVersion === 4));
  assert.equal(fake.sent[0].build, '1.0.0');
  assert.equal(fake.sent[0].platform, 'WEB');
  await krtu.shutdown();
});

test('statistics consent: unknown on the device sends statsAllowed false and no version; a player who turned statistics off sends false with the version (control: on, true)', async () => {
  const first = await setup({ optedOut: null });
  first.server.on('GET', '/v1/me/telemetry-opt-out', () => ({ status: 503, json: { error: { code: 'unavailable', message: 'x' } } }));
  const popup = await first.krtu.announcements.popup();
  first.krtu.announcements.openWindow(popup.pages).close();
  await tick();
  await first.krtu.flush();
  assert.ok(first.fake.events().length > 0);
  assert.ok(first.fake.events().every((e) => e.statsAllowed === false && e.consentVersion === null));
  await first.krtu.shutdown();
  const off = await setup({ optedOut: true });
  off.krtu.announcements.openWindow((await off.krtu.announcements.popup()).pages).close();
  await tick();
  await off.krtu.flush();
  assert.ok(off.fake.events().every((e) => e.statsAllowed === false && e.consentVersion === 4));
  await off.krtu.shutdown();
});

test('an announcement whose close waits to be sent is no page again (control: after the server took it, the server decides)', async () => {
  const { server, fake, krtu } = await setup();
  const popup = await krtu.announcements.popup();
  server.offline.add('/v1/me/announcements/events');
  krtu.announcements.openWindow(popup.pages).close();
  await tick();
  await krtu.flush();
  assert.equal(await krtu.announcements.waiting(), 4);
  fake.anns.push({ n: 3 });
  // Not in this launch's offered set: page 3 only, the closed two held back by the waiting closes.
  assert.deepEqual((await krtu.announcements.popup()).pages.map((p) => p.id), [ID(3)]);
  server.offline.delete('/v1/me/announcements/events');
  await krtu.flush();
  assert.equal(await krtu.announcements.waiting(), 0);
  await krtu.shutdown();
});

test('the record leaves only what recentIgnored names; an end the device knew does not remove it (control: the next read still sends it)', async () => {
  const fake = new AnnFake();
  const { server, krtu } = await setup({ fake });
  krtu.announcements.openWindow((await krtu.announcements.popup()).pages).dispose();
  await tick();
  fake.recentIgnored = [ID(1)];
  await krtu.announcements.popup();
  fake.recentIgnored = [];
  await krtu.announcements.popup();
  const reads = popups(server);
  assert.deepEqual(reads[1]!.json.recent.map((r: { id: string }) => r.id).sort(), [ID(1), ID(2)]);
  assert.deepEqual(reads[2]!.json.recent.map((r: { id: string }) => r.id), [ID(2)]);
  await krtu.shutdown();
});

test('an unchanged answer keeps the kept pages; a lower settings version never takes back a higher one', async () => {
  const fake = new AnnFake();
  fake.settingsVersion = 5;
  fake.openRefreshSeconds = 30;
  const { krtu } = await setup({ fake });
  await krtu.announcements.popup();
  assert.equal(krtu.announcements.settings.openRefreshSeconds, 30);
  fake.settingsVersion = 4;
  fake.openRefreshSeconds = 50;
  const again = await krtu.announcements.popup();
  // Unchanged pages come from the copy (filtered: nothing was offered yet in this launch).
  assert.equal(again.pages.length, 2);
  assert.equal(krtu.announcements.settings.openRefreshSeconds, 30);
  assert.equal(krtu.announcements.settings.settingsVersion, 5);
  fake.settingsVersion = 6;
  fake.openRefreshSeconds = 20;
  await krtu.announcements.inbox();
  assert.equal(krtu.announcements.settings.openRefreshSeconds, 20);
  await krtu.shutdown();
});

test('module off: the reads answer nothing and the badge is 0, the events still go and a late events badge is not applied; back on, the inbox is read again', async () => {
  const fake = new AnnFake();
  const s = await setup({ fake });
  const popup = await s.krtu.announcements.popup();
  s.server.offline.add('/v1/me/announcements/events');
  s.krtu.announcements.openWindow(popup.pages).close();
  await tick();
  fake.moduleOn = false;
  s.config.modules = { announcements: false };
  await s.krtu.refreshConfig();
  assert.equal(s.krtu.announcements.unreadCount, 0);
  assert.deepEqual((await s.krtu.announcements.popup()).pages, []);
  assert.deepEqual((await s.krtu.announcements.inbox()).items, []);
  s.server.offline.delete('/v1/me/announcements/events');
  // The server made this answer while the module was on: the badge stays 0, now and when the module comes back.
  fake.moduleOn = true;
  fake.unread = 3;
  await s.krtu.flush();
  assert.ok(fake.events().some((e) => e.type === 'close'));
  assert.equal(s.krtu.announcements.unreadCount, 0);
  // Control: the config turns it back on; the inbox is read in the same run and its badge is the one told.
  fake.unread = 1;
  const told: number[] = [];
  s.krtu.announcements.onChanged((n) => told.push(n));
  delete s.config.modules;
  const inboxBefore = s.server.calls.filter((c) => c.path === '/v1/me/announcements/inbox').length;
  await s.krtu.refreshConfig();
  await tick(30);
  assert.equal(s.server.calls.filter((c) => c.path === '/v1/me/announcements/inbox').length, inboxBefore + 1);
  assert.equal(s.krtu.announcements.unreadCount, 1);
  assert.deepEqual(told, [1]);
  await s.krtu.shutdown();
});

test('a 403 from a read says off only until the next config read; a cold launch reads despite a kept off (control: offline it gives nothing)', async () => {
  const store = memoryStore();
  const fake = new AnnFake();
  const first = await setup({ store, fake, config: { modules: { announcements: false } } });
  await first.krtu.refreshConfig();
  await first.krtu.shutdown();
  // The owner turned it on while this device was away; the kept config still says off.
  const second = await setup({ store, fake: new AnnFake(), config: {}, ready: false });
  await second.krtu.ready();
  const popup = await second.krtu.announcements.popup();
  assert.equal(popup.pages.length, 2);
  await second.krtu.shutdown();
  // Control: offline with the kept off, the inbox shows nothing.
  const third = await setup({ store, fake: new AnnFake(), config: { modules: { announcements: false } } });
  third.server.offline.add('/v1/me/announcements/inbox');
  assert.deepEqual((await third.krtu.announcements.inbox()).items, []);
  await third.krtu.shutdown();
});

test('an answer sent before this run first read the config is dropped when that read says otherwise (control: one that agrees is kept)', async () => {
  let release!: () => void;
  const fake = new AnnFake();
  fake.popupHold = new Promise((resolve) => (release = resolve));
  const s = await setup({ fake, config: { modules: { announcements: false } }, ready: false });
  const pending = s.krtu.announcements.popup();
  await s.krtu.refreshConfig();
  fake.popupHold = null;
  release();
  assert.deepEqual((await pending).pages, []);
  await s.krtu.shutdown();
  const agree = await setup({ config: {} });
  await agree.krtu.refreshConfig();
  assert.equal((await agree.krtu.announcements.popup()).pages.length, 2);
  await agree.krtu.shutdown();
});

test('off and on again while a read is on its way: its answer belongs to the first on period and is dropped (control: a read sent after it is kept)', async () => {
  const fake = new AnnFake();
  const s = await setup({ fake });
  await s.krtu.refreshConfig();
  await s.krtu.announcements.popup();
  let release!: () => void;
  fake.popupHold = new Promise((resolve) => (release = resolve));
  const pending = s.krtu.announcements.popup();
  await tick();
  s.config.modules = { announcements: false };
  await s.krtu.refreshConfig();
  delete s.config.modules;
  await s.krtu.refreshConfig();
  fake.anns.push({ n: 3 });
  fake.popupHold = null;
  release();
  assert.deepEqual((await pending).pages, []);
  assert.deepEqual((await s.krtu.announcements.popup()).pages.map((p) => p.id), [ID(1), ID(2), ID(3)]);
  await s.krtu.shutdown();
});

test('the queue sends 100 events in pieces of eventsMax one at a time; 413 re-splits to the new size; 429 stops and keeps all', async () => {
  const fake = new AnnFake();
  fake.anns = Array.from({ length: 34 }, (_, i) => ({ n: i + 1 }));
  const s = await setup({ fake });
  const popup = await s.krtu.announcements.popup();
  s.server.offline.add('/v1/me/announcements/events');
  for (let i = 0; i < 34; i += 1) await s.krtu.announcements.markOffered([popup.pages[i]!.id]);
  for (let i = 0; i < 34; i += 1) await s.krtu.announcements.markSeen(popup.pages[i]!.id, 'inbox');
  for (let i = 0; i < 32; i += 1) await s.krtu.announcements.click(popup.pages[i]!.id, 'inbox');
  assert.equal(await s.krtu.announcements.waiting(), 100);
  s.server.offline.delete('/v1/me/announcements/events');
  fake.rateLimited = true;
  const limited = await s.krtu.announcements.flush();
  assert.equal(limited.stoppedBy, 'events_rate_limited');
  assert.equal(await s.krtu.announcements.waiting(), 100);
  await s.krtu.shutdown();
  // A fresh SDK on the same store (no wait left in memory): the server's limit fell to 25.
  fake.rateLimited = false;
  fake.eventsMax = 25;
  const again = await Krtuworks.initialize(options(s.server, { store: s.store, locale: 'en' }));
  await again.ready();
  await again.announcements.flush();
  assert.equal(fake.events().length, 100);
  assert.deepEqual(fake.sent.map((b) => b.events.length), [25, 25, 25, 25]);
  assert.equal(await again.announcements.waiting(), 0);
  await again.shutdown();
});

test('a full queue drops the oldest offered, then a popup seen without a close; with only closes and clicks a new event is not kept', async () => {
  const fake = new AnnFake();
  fake.anns = Array.from({ length: 101 }, (_, i) => ({ n: i + 1 }));
  const s = await setup({ fake });
  const pages = (await s.krtu.announcements.popup()).pages;
  s.server.offline.add('/v1/me/announcements/events');
  await s.krtu.announcements.markOffered([pages[0]!.id]);
  await s.krtu.announcements.markSeen(pages[1]!.id, 'popup');
  for (let i = 2; i < 100; i += 1) await s.krtu.announcements.click(pages[i]!.id, 'inbox');
  assert.equal(await s.krtu.announcements.waiting(), 100);
  // The 101st: the offered one goes.
  await s.krtu.announcements.click(pages[100]!.id, 'inbox');
  assert.equal(await s.krtu.announcements.waiting(), 100);
  // Then the popup seen (its announcement has no close waiting); an inbox seen is never dropped for room.
  await s.krtu.announcements.markSeen(pages[2]!.id, 'inbox');
  assert.equal(await s.krtu.announcements.waiting(), 100);
  // Now only clicks and closes: a new one is not kept.
  await s.krtu.announcements.markOffered([pages[4]!.id]);
  assert.equal(await s.krtu.announcements.waiting(), 100);
  s.server.offline.delete('/v1/me/announcements/events');
  await s.krtu.announcements.flush();
  await s.krtu.announcements.flush();
  const types = fake.events().map((e) => e.type);
  assert.equal(types.filter((t) => t === 'offered').length, 0);
  assert.deepEqual(fake.events().filter((e) => e.type === 'seen').map((e) => e.surface), ['inbox']);
  assert.equal(types.filter((t) => t === 'click').length, 99);
  await s.krtu.shutdown();
});

test('the same event twice is one entry: a second seen of a page keeps the earliest (control: another type is its own entry)', async () => {
  const { server, fake, krtu } = await setup();
  const pages = (await krtu.announcements.popup()).pages;
  server.offline.add('/v1/me/announcements/events');
  await krtu.announcements.markSeen(pages[0]!.id, 'inbox');
  await tick(1_100);
  await krtu.announcements.markSeen(pages[0]!.id, 'inbox');
  assert.equal(await krtu.announcements.waiting(), 1);
  await krtu.announcements.click(pages[0]!.id, 'inbox');
  assert.equal(await krtu.announcements.waiting(), 2);
  server.offline.delete('/v1/me/announcements/events');
  await krtu.flush();
  const seen = fake.events().filter((e) => e.type === 'seen');
  assert.equal(seen.length, 1);
  await krtu.shutdown();
});

test('deferred events stay and are not chosen again for 10 minutes; the entries behind them go in the same send (control: final answers leave)', async () => {
  const fake = new AnnFake();
  fake.anns = [{ n: 1 }, { n: 2 }];
  fake.eventStatus.set(1, 'deferred');
  const { krtu } = await setup({ fake });
  const pages = (await krtu.announcements.popup()).pages;
  await krtu.announcements.markSeen(pages[0]!.id, 'inbox');
  await krtu.announcements.markSeen(pages[1]!.id, 'inbox');
  fake.eventsMax = 1;
  await krtu.announcements.flush();
  assert.equal(await krtu.announcements.waiting(), 1);
  assert.deepEqual(fake.events().map((e) => e.id), [ID(1), ID(2)]);
  await krtu.announcements.flush();
  assert.equal(fake.events().length, 2, 'the deferred one is not chosen again yet');
  await krtu.shutdown();
});

test('events made in an older build go in their own piece with that build', async () => {
  const store = memoryStore();
  const first = await setup({ store });
  const pages = (await first.krtu.announcements.popup()).pages;
  first.server.offline.add('/v1/me/announcements/events');
  await first.krtu.announcements.markSeen(pages[0]!.id, 'inbox');
  await first.krtu.shutdown();
  const fake = new AnnFake();
  const second = await setup({ store, fake, opts: { build: '1.1.0' } });
  await second.krtu.announcements.markSeen(ID(2), 'inbox');
  await second.krtu.flush();
  assert.deepEqual(fake.sent.map((b) => [b.build, b.events.length]), [['1.0.0', 1], ['1.1.0', 1]]);
  await second.krtu.shutdown();
});

test('another player never sees or sends the queue of the one before (control: back, that queue goes with their own token)', async () => {
  const server = new FakeServer();
  let who = 'pw_aaaaaaaaaaaaaaaa';
  const fake = new AnnFake().install(server);
  server.on('GET', '/v1/apps/buried/config', () => ({ json: { appId: 'app_x', environment: 'TEST', platform: 'WEB', version: '1.0', config: {}, switches: [], serverTime: new Date().toISOString() } }));
  server.on('GET', '/v1/me/telemetry-opt-out', () => ({ json: { optedOut: false, updatedAt: null, consentVersion: 1 } }));
  server.on('POST', '/oidc/device-key/challenge', () => ({ json: { nonce: 'n'.padEnd(43, 'x'), expires_in: 60 } }));
  server.on('POST', '/oidc/token', () => ({ json: tokenAnswer(who) }));
  server.on('POST', '/oidc/token/revocation', () => ({ status: 200, json: {} }));
  const subjects: string[] = [];
  server.on('POST', '/v1/me/announcements/events', (call) => {
    const sub = JSON.parse(Buffer.from(call.headers.get('authorization')!.split(' ')[1]!.split('.')[1]!, 'base64url').toString()).sub;
    subjects.push(sub);
    fake.sent.push(call.json);
    return { json: { accepted: 1, results: call.json.events.map((e: any) => ({ entryId: e.entryId, id: e.id, type: e.type, status: 'ok' })), unreadCount: 0 } };
  });
  const krtu = await Krtuworks.initialize(options(server, { store: memoryStore(), locale: 'en' }));
  await krtu.signInAsGuest({ birthDate: '2000-01-01', acceptedTerms: 'TERMS:v1 PRIVACY:v2' });
  await krtu.ready();
  const pages = (await krtu.announcements.popup()).pages;
  server.offline.add('/v1/me/announcements/events');
  await krtu.announcements.markSeen(pages[0]!.id, 'inbox');
  assert.equal(await krtu.announcements.waiting(), 1);
  await krtu.signOut();
  who = 'pw_bbbbbbbbbbbbbbbb';
  await krtu.signInAsGuest({ birthDate: '2000-01-01', acceptedTerms: 'TERMS:v1 PRIVACY:v2' });
  await krtu.ready();
  assert.equal(krtu.player?.subject, 'pw_bbbbbbbbbbbbbbbb');
  assert.equal(await krtu.announcements.waiting(), 0);
  assert.equal(krtu.announcements.unreadCount, 0);
  server.offline.delete('/v1/me/announcements/events');
  await krtu.flush();
  assert.deepEqual(subjects, []);
  await krtu.signOut();
  who = 'pw_aaaaaaaaaaaaaaaa';
  await krtu.signInAsGuest({ birthDate: '2000-01-01', acceptedTerms: 'TERMS:v1 PRIVACY:v2' });
  await krtu.ready();
  await krtu.flush();
  assert.deepEqual(subjects, ['pw_aaaaaaaaaaaaaaaa']);
  assert.equal(fake.events()[0].id, ID(1));
  await krtu.shutdown();
});

test('the open window checks its pages: a withdrawn one leaves, a deferred one stays with its button off, a visible one takes its current text', async () => {
  const fake = new AnnFake();
  fake.anns = [{ n: 1 }, { n: 2 }, { n: 3 }];
  const { krtu } = await setup({ fake });
  const screen = krtu.announcements.openWindow((await krtu.announcements.popup()).pages);
  await tick();
  fake.anns = [{ n: 2, state: 'deferred' }, { n: 3, title: 'Fixed typo' }];
  let changes = 0;
  screen.onChange(() => (changes += 1));
  await screen.round();
  assert.deepEqual(screen.items.map((i) => i.id), [ID(2), ID(3)]);
  assert.equal(screen.uncertain(ID(2)), true);
  assert.equal(screen.button(ID(2)), null);
  assert.equal(screen.items[1]!.title, 'Fixed typo');
  assert.ok(screen.button(ID(3)));
  assert.ok(changes > 0);
  // Control: the key is back, the deferred one is visible again with its button.
  fake.anns = [{ n: 2 }, { n: 3, title: 'Fixed typo' }];
  await screen.round();
  assert.equal(screen.uncertain(ID(2)), false);
  assert.ok(screen.button(ID(2)));
  screen.close();
  await krtu.shutdown();
});

test('scheduled and ended both take a page off the open screen; a state the SDK does not know does too (control: visible stays)', async () => {
  const fake = new AnnFake();
  fake.anns = [{ n: 1 }, { n: 2 }, { n: 3 }, { n: 4 }];
  const { krtu } = await setup({ fake });
  const screen = krtu.announcements.openWindow((await krtu.announcements.popup()).pages);
  await tick();
  fake.anns = [{ n: 1, state: 'scheduled' }, { n: 2, state: 'ended' }, { n: 3, state: 'paused' }, { n: 4 }];
  await screen.round();
  assert.deepEqual(screen.items.map((i) => i.id), [ID(4)]);
  const checked = await krtu.announcements.check([{ id: ID(1), surface: 'popup' }, { id: ID(2), surface: 'popup' }]);
  assert.deepEqual(checked.map((c) => [c.state, c.item]), [['scheduled', null], ['ended', null]]);
  screen.dispose();
  await krtu.shutdown();
});

test('a round over the item limit is split in the same round (too_many_items), and every item is checked', async () => {
  const fake = new AnnFake();
  fake.anns = Array.from({ length: 10 }, (_, i) => ({ n: i + 1 }));
  const { server, krtu } = await setup({ fake });
  const screen = krtu.announcements.openInbox((await krtu.announcements.inbox()).items);
  await tick();
  fake.checkMax = 6;
  fake.anns = fake.anns.slice(0, 9);
  await screen.round();
  assert.equal(screen.items.length, 9);
  const checks = server.calls.filter((c) => c.path === '/v1/me/announcements/check').slice(-3);
  assert.deepEqual(checks.map((c) => c.json.items.length), [10, 6, 4]);
  screen.dispose();
  await krtu.shutdown();
});

test('an unanswered round leaves the items in place but uncertain (control: answered, certain)', async () => {
  const { server, krtu } = await setup({ fake: Object.assign(new AnnFake(), { openRefreshSeconds: 50 }) });
  const screen = krtu.announcements.openWindow((await krtu.announcements.popup()).pages);
  await tick();
  assert.equal(screen.uncertain(ID(1)), false);
  server.offline.add('/v1/me/announcements/check');
  await screen.round();
  assert.equal(screen.items.length, 2);
  assert.equal(screen.uncertain(ID(1)), true);
  assert.equal(await screen.press(ID(1)), null);
  screen.dispose();
  await krtu.shutdown();
});

test('a press asks first: visible gives the current target once and closes the window with a click; withdrawn opens nothing (control)', async () => {
  const fake = new AnnFake();
  const { krtu } = await setup({ fake });
  const screen = krtu.announcements.openWindow((await krtu.announcements.popup()).pages);
  await tick();
  fake.anns = [{ n: 1, button: { label: 'Go', kind: 'deeplink', target: 'store/season-pass' } }, { n: 2 }];
  const action = await screen.press(ID(1));
  assert.deepEqual(action, { id: ID(1), kind: 'deeplink', target: 'store/season-pass' });
  assert.equal(screen.isOpen, false);
  await tick();
  await krtu.flush();
  const clicks = fake.events().filter((e) => e.type === 'click');
  assert.equal(clicks.length, 1);
  assert.ok(typeof clicks[0].seenAt === 'number');
  assert.equal(clicks[0].impressionId, fake.events().find((e) => e.type === 'seen' && e.id === ID(1)).impressionId);
  // Withdrawn: nothing opens, it leaves the screen.
  const second = krtu.announcements.openInbox((await krtu.announcements.inbox()).items);
  await tick();
  second.show(ID(2));
  fake.anns = [{ n: 1 }];
  assert.equal(await second.press(ID(2)), null);
  assert.deepEqual(second.items.map((i) => i.id), [ID(1)]);
  second.dispose();
  await krtu.shutdown();
});

test('a press whose answer comes after the screen closed, or after the player moved to another page, opens nothing', async () => {
  const fake = new AnnFake();
  const { krtu } = await setup({ fake });
  const screen = krtu.announcements.openWindow((await krtu.announcements.popup()).pages);
  await tick();
  let release!: () => void;
  fake.checkHold = new Promise((resolve) => (release = resolve));
  const pressed = screen.press(ID(1));
  screen.show(ID(2));
  release();
  fake.checkHold = null;
  assert.equal(await pressed, null);
  let release2!: () => void;
  fake.checkHold = new Promise((resolve) => (release2 = resolve));
  screen.show(ID(1));
  const again = screen.press(ID(1));
  screen.close();
  release2();
  fake.checkHold = null;
  assert.equal(await again, null);
  await krtu.shutdown();
});

test('per item freshness: an older round answer never overrides what a newer round said (control: a later round applies)', async () => {
  const fake = new AnnFake();
  const { krtu } = await setup({ fake });
  const screen = krtu.announcements.openInbox((await krtu.announcements.inbox()).items);
  await tick();
  let release!: () => void;
  fake.checkHold = new Promise((resolve) => (release = resolve));
  const older = screen.round();
  await tick();
  // While the older round is held, the text is fixed and a newer round is answered first.
  fake.checkHold = null;
  fake.anns = [{ n: 1 }, { n: 2, title: 'New' }];
  await screen.round();
  assert.equal(screen.items[1]!.title, 'New');
  // The held round was asked before: its deferred answer for page 2 is dropped.
  fake.anns = [{ n: 1 }, { n: 2, state: 'deferred' }];
  release();
  await older;
  assert.equal(screen.uncertain(ID(2)), false);
  assert.equal(screen.items[1]!.title, 'New');
  // Control: a round asked after it does apply.
  await screen.round();
  assert.equal(screen.uncertain(ID(2)), true);
  screen.dispose();
  await krtu.shutdown();
});

test('a 403 sent before the first config read is dropped when that read says on (control: a 403 after it turns the module off)', async () => {
  let release!: () => void;
  let configGo!: () => void;
  const configHeld = new Promise<void>((resolve) => (configGo = resolve));
  const fake = new AnnFake();
  fake.popupHold = new Promise((resolve) => (release = resolve));
  const s = await setup({
    fake,
    ready: false,
    routes: (srv) =>
      srv.on('GET', '/v1/apps/buried/config', async () => {
        await configHeld;
        return { json: { appId: 'app_x', environment: 'TEST', platform: 'WEB', version: '1.0', config: {}, switches: [], serverTime: new Date().toISOString() } };
      }),
  });
  const pending = s.krtu.announcements.popup();
  await tick();
  configGo();
  await s.krtu.refreshConfig();
  fake.moduleOn = false;
  fake.popupHold = null;
  release();
  assert.deepEqual((await pending).pages, []);
  fake.moduleOn = true;
  assert.equal((await s.krtu.announcements.inbox()).items.length, 2);
  fake.moduleOn = false;
  assert.equal((await s.krtu.announcements.inbox()).items.length, 0);
  fake.moduleOn = true;
  const before = s.server.calls.length;
  assert.equal((await s.krtu.announcements.inbox()).items.length, 0);
  assert.equal(s.server.calls.length, before, 'off until the next config read: nothing asked');
  await s.krtu.shutdown();
});

test('a merge moves the queue to the player it went into; run again it adds nothing twice, and closes are never dropped for room', async () => {
  const { krtu, store } = await setup();
  const prefix = (o: string) => `krtu:buried.test.web:announcements:${o}:q:`;
  const entry = (o: string, n: number, type: string) => ({
    entryId: `0193a000-0000-7000-8000-${String(n).padStart(12, '0')}`,
    owner: o,
    madeMs: n,
    id: ID(n),
    ticket: TICKET(n),
    type,
    surface: 'popup',
    impressionId: `0193a000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    at: 1_800_000_000,
    seenAt: 1_800_000_000,
    statsAllowed: false,
    consentVersion: null,
    platform: 'WEB',
    build: '1.0.0',
    deferredUntil: null,
  });
  const to = krtu.player!.subject;
  for (let n = 1; n <= 60; n += 1) await store.set(prefix('pw_old') + entry('pw_old', n, 'close').entryId, entry('pw_old', n, 'close'));
  for (let n = 61; n <= 120; n += 1) await store.set(prefix(to) + entry(to, n, n % 2 ? 'close' : 'offered').entryId, entry(to, n, n % 2 ? 'close' : 'offered'));
  await krtu.announcements.move('pw_old', to);
  // 90 closes kept (none dropped), the offered dropped down to 100 total.
  const keys = await store.keys(prefix(to));
  assert.equal(keys.length, 100);
  assert.equal((await store.keys(prefix('pw_old'))).length, 0);
  await krtu.announcements.move('pw_old', to);
  assert.equal((await store.keys(prefix(to))).length, 100);
  await krtu.shutdown();
});

/** A gate the test opens. */
function gate(): { wait: Promise<void>; open: () => void } {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => (open = resolve));
  return { wait, open };
}

/** A store whose writes of queued events wait while `blocked` holds. */
function blockingStore(): { store: KrtuStore; block: () => void; unblock: () => void } {
  const inner = memoryStore();
  let held: { wait: Promise<void>; open: () => void } | null = null;
  return {
    store: {
      get: (key) => inner.get(key),
      async set(key, value) {
        if (held && key.includes(':announcements:') && key.includes(':q:')) await held.wait;
        await inner.set(key, value);
      },
      delete: (key) => inner.delete(key),
      keys: (prefix) => inner.keys(prefix),
    },
    block: () => {
      held = gate();
    },
    unblock: () => {
      held?.open();
      held = null;
    },
  };
}

test('a screen gives at most one action: two presses answered in reverse order while the click write waits get one action, and the screen closes at once (control: no third)', async () => {
  const blocking = blockingStore();
  const fake = new AnnFake();
  const { krtu } = await setup({ fake, store: blocking.store });
  const screen = krtu.announcements.openWindow((await krtu.announcements.popup()).pages);
  await tick(50);
  const first = gate();
  const second = gate();
  fake.checkGates.push(first.wait, second.wait);
  blocking.block();
  const pressA = screen.press(ID(1));
  const pressB = screen.press(ID(1));
  await tick();
  second.open();
  await tick();
  // B's answer came first: it took the action and closed the screen before its click was written.
  assert.equal(screen.isOpen, false);
  first.open();
  assert.equal(await pressA, null);
  assert.equal(await screen.press(ID(1)), null);
  blocking.unblock();
  const action = await pressB;
  assert.deepEqual(action, { id: ID(1), kind: 'url', target: 'https://example.com/a' });
  await krtu.flush();
  assert.equal(fake.events().filter((e) => e.type === 'click').length, 1);
  await krtu.shutdown();
});

test('a press answered after the player signed out gives no action (control: the same press with the player still in gives one)', async () => {
  const fake = new AnnFake();
  const { krtu } = await setup({ fake });
  const screen = krtu.announcements.openWindow((await krtu.announcements.popup()).pages);
  await tick(50);
  const held = gate();
  fake.checkGates.push(held.wait);
  const press = screen.press(ID(1));
  await tick();
  await krtu.signOut();
  held.open();
  assert.equal(await press, null);
  await krtu.shutdown();
  const other = await setup();
  const window = other.krtu.announcements.openWindow((await other.krtu.announcements.popup()).pages);
  await tick(50);
  assert.ok(await window.press(ID(1)));
  await other.krtu.shutdown();
});

test('a press before the window first check waits for it, then carries on; a page withdrawn on the way leaves at that check and opens nothing (control: confirmed, it opens)', async () => {
  const fake = new AnnFake();
  const held = gate();
  fake.checkGates.push(held.wait);
  const { server, krtu } = await setup({ fake });
  const screen = krtu.announcements.openWindow((await krtu.announcements.popup()).pages);
  await tick();
  assert.equal(screen.confirmed(ID(1)), false);
  assert.ok(screen.button(ID(1)), 'the button is drawn before the check');
  const checks = server.calls.filter((c) => c.path === '/v1/me/announcements/check').length;
  let settled = false;
  const pressed = screen.press(ID(1)).then((a) => ((settled = true), a));
  await tick(30);
  assert.equal(settled, false, 'the press waits for the first check');
  assert.equal(server.calls.filter((c) => c.path === '/v1/me/announcements/check').length, checks, 'and asks nothing of its own yet');
  held.open();
  assert.deepEqual(await pressed, { id: ID(1), kind: 'url', target: 'https://example.com/a' });
  assert.equal(screen.isOpen, false);
  // Withdrawn while the first check is on its way: that check takes it off and the press opens nothing.
  const held2 = gate();
  fake.checkGates.push(held2.wait);
  const second = krtu.announcements.openInbox((await krtu.announcements.inbox()).items);
  await tick();
  second.show(ID(1));
  const pressed2 = second.press(ID(1));
  fake.anns = [{ n: 2 }];
  held2.open();
  assert.equal(await pressed2, null);
  assert.deepEqual(second.items.map((i) => i.id), [ID(2)]);
  assert.ok(second.isOpen);
  second.dispose();
  await krtu.shutdown();
});

test('a press the server does not answer in time leaves the announcement uncertain, its button off (control: the next round confirms it and the button is back)', async () => {
  const { server, krtu } = await setup({ fake: new AnnFake() });
  const screen = krtu.announcements.openWindow((await krtu.announcements.popup()).pages);
  await tick(30);
  assert.equal(screen.confirmed(ID(1)), true);
  server.offline.add('/v1/me/announcements/check');
  assert.equal(await screen.press(ID(1)), null);
  assert.equal(screen.uncertain(ID(1)), true);
  assert.equal(screen.button(ID(1)), null);
  assert.ok(screen.isOpen);
  server.offline.delete('/v1/me/announcements/check');
  await screen.round();
  assert.equal(screen.uncertain(ID(1)), false);
  assert.ok(screen.button(ID(1)));
  screen.dispose();
  await krtu.shutdown();
});

test('inbox 200/200: an older answer that comes last never brings back a withdrawn item or its badge, online or offline (control: a newer answer is taken)', async () => {
  const fake = new AnnFake();
  const { server, krtu } = await setup({ fake });
  await krtu.announcements.inbox();
  fake.unread = 1;
  fake.anns = [{ n: 1 }];
  const old = gate();
  fake.inboxGates.push(old.wait);
  const older = krtu.announcements.inbox();
  await tick();
  fake.anns = [];
  fake.unread = 0;
  const newer = await krtu.announcements.inbox();
  assert.deepEqual(newer.items, []);
  old.open();
  const late = await older;
  assert.deepEqual(late.items, []);
  assert.equal(krtu.announcements.unreadCount, 0);
  server.offline.add('/v1/me/announcements/inbox');
  const offline = await krtu.announcements.inbox();
  assert.deepEqual(offline.items, []);
  assert.equal(offline.unreadCount, 0);
  server.offline.delete('/v1/me/announcements/inbox');
  fake.anns = [{ n: 3 }];
  fake.unread = 1;
  assert.deepEqual((await krtu.announcements.inbox()).items.map((i) => i.id), [ID(3)]);
  assert.equal(krtu.announcements.unreadCount, 1);
  await krtu.shutdown();
});

test('inbox 200/304: a 304 that confirms the copy a newer answer already replaced does not make that copy fresh (control: a 304 for the stored copy does)', async () => {
  const fake = new AnnFake();
  const { server, krtu, store } = await setup({ fake });
  await krtu.announcements.inbox();
  // Both sent with the first ETag: the first is answered 200 with a new list, the second 304 (the list was back).
  const one = gate();
  const two = gate();
  fake.inboxGates.push(one.wait, two.wait);
  fake.anns = [{ n: 1 }];
  const first = krtu.announcements.inbox();
  await tick();
  fake.anns = [{ n: 1 }, { n: 2 }];
  const second = krtu.announcements.inbox();
  await tick();
  one.open();
  await first;
  const key = (await store.keys('krtu:')).find((k) => /:announcements:pw_/.test(k) && !k.includes(':q:') && !k.endsWith(':lock'))!;
  const aged = (await store.get<any>(key))!;
  assert.deepEqual(aged.inbox.items.map((i: { id: string }) => i.id), [ID(1)]);
  aged.inbox.validatedAt -= 30 * 86_400_000;
  await store.set(key, aged);
  two.open();
  await second;
  server.offline.add('/v1/me/announcements/inbox');
  assert.deepEqual((await krtu.announcements.inbox()).items, [], 'a 304 for the first ETag does not refresh the copy of the second');
  server.offline.delete('/v1/me/announcements/inbox');
  // Control: the stored copy's own 304 refreshes it.
  fake.anns = [{ n: 1 }];
  assert.equal((await krtu.announcements.inbox()).stale, false);
  server.offline.add('/v1/me/announcements/inbox');
  assert.deepEqual((await krtu.announcements.inbox()).items.map((i) => i.id), [ID(1)]);
  await krtu.shutdown();
});

test('inbox in two tabs on one store: one tab late older answer leaves the other tab newer copy (control: each tab reads the newest)', async () => {
  const fake = new AnnFake();
  const a = await setup({ fake });
  const b = await Krtuworks.initialize(options(a.server, { store: a.store, locale: 'en' }));
  await b.ready();
  fake.anns = [{ n: 1 }];
  fake.unread = 1;
  const old = gate();
  fake.inboxGates.push(old.wait);
  const older = a.krtu.announcements.inbox();
  await tick();
  fake.anns = [];
  fake.unread = 0;
  assert.deepEqual((await b.announcements.inbox()).items, []);
  old.open();
  assert.deepEqual((await older).items, []);
  a.server.offline.add('/v1/me/announcements/inbox');
  assert.deepEqual((await b.announcements.inbox()).items, []);
  assert.deepEqual((await a.krtu.announcements.inbox()).items, []);
  await b.shutdown();
  await a.krtu.shutdown();
});

test('shared settings in two tabs: a late version 2 never overwrites the stored version 3, and too_many_events moves only the piece size (control: version 4 is taken)', async () => {
  const fake = new AnnFake();
  const a = await setup({ fake });
  const b = await Krtuworks.initialize(options(a.server, { store: a.store, locale: 'en' }));
  await b.ready();
  await a.krtu.announcements.inbox();
  const one = [{ id: ID(1), surface: 'popup' as const }];
  await b.announcements.check(one);
  fake.settingsVersion = 3;
  fake.offlineDays = 1;
  await a.krtu.announcements.check(one);
  fake.settingsVersion = 2;
  fake.offlineDays = 5;
  await b.announcements.check(one);
  const stored = async () => (await a.store.get<any>('krtu:buried.test.web:announcements-settings'))!;
  assert.equal((await stored()).settingsVersion, 3);
  assert.equal((await stored()).offlineDays, 1);
  assert.equal(b.announcements.settings.settingsVersion, 3);
  // A piece too large: only eventsMax moves.
  const pages = (await b.announcements.popup()).pages;
  fake.eventsMax = 1;
  await b.announcements.markSeen(pages[0]!.id, 'inbox');
  await b.announcements.markSeen(pages[1]!.id, 'inbox');
  await b.announcements.flush();
  assert.equal((await stored()).eventsMax, 1);
  assert.equal((await stored()).settingsVersion, 3);
  assert.equal((await stored()).offlineDays, 1);
  const c = await Krtuworks.initialize(options(a.server, { store: a.store, locale: 'en' }));
  await c.ready();
  await c.announcements.inbox();
  assert.equal(c.announcements.settings.offlineDays, 1);
  assert.equal(c.announcements.settings.settingsVersion, 3);
  // Control: version 4 is taken.
  fake.settingsVersion = 4;
  fake.offlineDays = 2;
  await b.announcements.check(one);
  assert.equal((await stored()).settingsVersion, 4);
  assert.equal((await stored()).offlineDays, 2);
  await c.shutdown();
  await b.shutdown();
  await a.krtu.shutdown();
});

test('an unknown answer for an event moved from a merged account is tried once more, then dropped (control: unknown for the player own event is dropped at once)', async () => {
  const fake = new AnnFake();
  const { krtu, store } = await setup({ fake });
  const to = krtu.player!.subject;
  const prefix = (o: string) => `krtu:buried.test.web:announcements:${o}:q:`;
  const entry = (o: string, n: number) => ({
    entryId: `0193a000-0000-7000-8000-${String(n).padStart(12, '0')}`,
    owner: o, madeMs: n, id: ID(n), ticket: TICKET(n), type: 'close', surface: 'popup',
    impressionId: `0193a000-0000-4000-8000-${String(n).padStart(12, '0')}`, at: 1_800_000_000, seenAt: 1_800_000_000,
    statsAllowed: false, consentVersion: null, platform: 'WEB', build: '1.0.0', deferredUntil: null,
  });
  await store.set(prefix('pw_old') + entry('pw_old', 7).entryId, entry('pw_old', 7));
  await store.set(prefix(to) + entry(to, 8).entryId, entry(to, 8));
  await krtu.announcements.move('pw_old', to);
  fake.eventStatus.set(7, 'unknown');
  fake.eventStatus.set(8, 'unknown');
  await krtu.announcements.flush();
  const left = await store.keys(prefix(to));
  assert.equal(left.length, 1, 'the moved entry stays for one more try; the own one is gone');
  const kept = (await store.get<any>(left[0]!))!;
  assert.equal(kept.id, ID(7));
  assert.equal(kept.unknownRetried, true);
  assert.ok(kept.deferredUntil > Date.now());
  await store.set(left[0]!, { ...kept, deferredUntil: Date.now() - 1 });
  await krtu.announcements.flush();
  assert.equal((await store.keys(prefix(to))).length, 0);
  await krtu.shutdown();
});

test('the ready-made window opens on the launch pages and hands back the pressed action; the section opens on the inbox; no page, no window (control)', async () => {
  const fake = new AnnFake();
  const { krtu } = await setup({ fake });
  const seen: string[][] = [];
  const host: UiHost = {
    show: () => {
      throw new Error('no screen expected');
    },
    remind: () => ({ answer: Promise.resolve('later'), close: () => undefined }),
    announcements: async (screen) => {
      seen.push(screen.items.map((i) => i.id));
      screen.show(screen.items[0]!.id);
      return screen.press(screen.items[0]!.id);
    },
    announcementInbox: async (screen, options) => {
      seen.push([`inbox:${options.stale}`, ...screen.items.map((i) => i.id)]);
      screen.close();
      return null;
    },
  };
  const ui = new KrtuworksUi(krtu, host, { linkReminder: false, askAfterCrash: false });
  const action = await ui.showAnnouncements();
  assert.deepEqual(seen[0], [ID(1), ID(2)]);
  assert.deepEqual(action, { id: ID(1), kind: 'url', target: 'https://example.com/a' });
  assert.equal(await ui.showAnnouncementInbox(), null);
  assert.deepEqual(seen[1], ['inbox:false', ID(1), ID(2)]);
  // Every page was offered in this launch: no window at the next pause.
  assert.equal(await ui.showAnnouncements(), null);
  assert.equal(seen.length, 2);
  ui.dispose();
  await krtu.shutdown();
});

test('a press answered after a newer check changed the button: removed, retargeted or deferred it opens nothing old (control: nothing changed gives the action; retargeted gives the current target)', async () => {
  const run = async (change: ((fake: AnnFake) => void) | null) => {
    const fake = new AnnFake();
    const { krtu } = await setup({ fake });
    const screen = krtu.announcements.openWindow((await krtu.announcements.popup()).pages);
    await tick(50);
    const held = gate();
    fake.checkLateGates.push(held.wait);
    const press = screen.press(ID(1));
    await tick(30);
    if (change) {
      change(fake);
      await screen.round();
    }
    held.open();
    const action = await press;
    screen.dispose();
    await krtu.shutdown();
    return action;
  };
  assert.deepEqual(await run(null), { id: ID(1), kind: 'url', target: 'https://example.com/a' });
  assert.equal(await run((f) => (f.anns[0]!.button = null)), null);
  assert.equal(await run((f) => (f.anns[0]!.state = 'deferred')), null);
  assert.deepEqual(await run((f) => (f.anns[0]!.button = { label: 'Open', kind: 'url', target: 'https://example.com/new' })), { id: ID(1), kind: 'url', target: 'https://example.com/new' });
});

test('an older popup read answered after a newer one gives the caller nothing and puts nothing back (control: the newer read is the one shown)', async () => {
  const fake = new AnnFake();
  const { krtu } = await setup({ fake });
  assert.equal((await krtu.announcements.popup()).pages.length, 2);
  fake.anns.push({ n: 3 });
  const held = gate();
  fake.popupLateGates.push(held.wait);
  const old = krtu.announcements.popup();
  await tick(30);
  // The older read was answered with both pages; they are withdrawn before a newer read.
  fake.anns = [];
  fake.unread = 0;
  const newer = await krtu.announcements.popup();
  assert.deepEqual(newer.pages, []);
  held.open();
  const late = await old;
  assert.deepEqual(late.pages, []);
  // Control: with nothing in between the single read gives its pages.
  const other = await setup({ fake: new AnnFake() });
  assert.equal((await other.krtu.announcements.popup()).pages.length, 2);
  await krtu.shutdown();
  await other.krtu.shutdown();
});

test('a section press whose player went back to the list opens nothing, and a stale section is stale no more after a read that came (control: the player still on it gets the action)', async () => {
  const run = async (leave: boolean) => {
    const fake = new AnnFake();
    const { krtu } = await setup({ fake });
    const screen = krtu.announcements.openInbox((await krtu.announcements.inbox()).items);
    await tick(50);
    screen.show(ID(1));
    const held = gate();
    fake.checkLateGates.push(held.wait);
    const press = screen.press(ID(1));
    await tick(30);
    if (leave) screen.show(null);
    held.open();
    const action = await press;
    await krtu.shutdown();
    return action;
  };
  assert.deepEqual(await run(false), { id: ID(1), kind: 'url', target: 'https://example.com/a' });
  assert.equal(await run(true), null);

  const { krtu } = await setup({ fake: new AnnFake() });
  const stale = krtu.announcements.openInbox((await krtu.announcements.inbox()).items, { stale: true });
  assert.equal(stale.stale, true);
  krtu.announcements.foreground();
  await tick(60);
  assert.equal(stale.stale, false);
  const fresh = krtu.announcements.openInbox((await krtu.announcements.inbox()).items);
  assert.equal(fresh.stale, false);
  stale.dispose();
  fresh.dispose();
  await krtu.shutdown();
});

test('the ready-made window marks a page seen only once the host drew it: a host that never draws leaves no seen (control: one that shows the first page leaves one)', async () => {
  const run = async (draws: boolean) => {
    const fake = new AnnFake();
    const { krtu } = await setup({ fake });
    const host: UiHost = {
      show: () => {
        throw new Error('no screen expected');
      },
      remind: () => ({ answer: Promise.resolve('later'), close: () => undefined }),
      announcements: async (screen) => {
        if (draws) screen.show(screen.items[0]!.id);
        screen.close();
        return null;
      },
      announcementInbox: async () => null,
    };
    const ui = new KrtuworksUi(krtu, host, { linkReminder: false, askAfterCrash: false });
    await ui.showAnnouncements();
    await krtu.flush();
    const events = fake.events();
    ui.dispose();
    await krtu.shutdown();
    return { offered: events.filter((e) => e.type === 'offered').length, seen: events.filter((e) => e.type === 'seen').length };
  };
  const never = await run(false);
  assert.ok(never.offered > 0, 'delivery is still recorded');
  assert.equal(never.seen, 0);
  assert.equal((await run(true)).seen, 1);
});

test('an event the server refuses with an error of its own does not block the ones behind it, and is given up only after the server kept taking others (control: a server that is down gives nothing up)', async () => {
  const { server, fake, krtu } = await setup();
  const popup = await krtu.announcements.popup();
  const take = server['routes'].get('POST /v1/me/announcements/events')!;
  let down = true;
  server.offline.add('/v1/me/announcements/events');
  const screen = krtu.announcements.openWindow(popup.pages);
  screen.show(ID(1));
  screen.show(ID(2));
  screen.close();
  await tick();
  await krtu.flush();
  server.offline.delete('/v1/me/announcements/events');
  const total = await krtu.announcements.waiting();
  const poisonIds = new Set([ID(1)]);
  server.on('POST', '/v1/me/announcements/events', async (call) => {
    if (down || call.json.events.some((e: { id: string }) => poisonIds.has(e.id))) return { status: 500, json: { error: { code: 'internal_error', message: 'x' } } };
    return take(call);
  });
  for (let i = 0; i < 14; i += 1) await krtu.flush();
  assert.equal(await krtu.announcements.waiting(), total, 'a server that is down: nothing given up, however often');
  down = false;
  for (let i = 0; i < 20; i += 1) await krtu.flush();
  // A refused event is given up when the server takes another one first and then refuses it again: here is another one.
  await krtu.announcements.markSeen(ID(2), 'inbox');
  for (let i = 0; i < 3; i += 1) await krtu.flush();
  assert.ok(fake.events().length > 0 && fake.events().every((e) => e.id !== ID(1)), 'the events of the other announcement went');
  assert.equal(await krtu.announcements.waiting(), 0, 'the refused ones were given up once the server kept taking others');
  await krtu.shutdown();
});
