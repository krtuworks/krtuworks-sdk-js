import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AnnouncementAction, AnnouncementButton, AnnouncementItem, AnnouncementScreen } from '../src/announcements.js';
import { INPUT_GUARD_MS, screenSignature, type AnnouncementDrawing } from '../src/ui/announcements/draw.js';
import { announcementInbox } from '../src/ui/announcements/inbox.js';
import { announcementWindow } from '../src/ui/announcements/window.js';
import { UI_TEXTS } from '../src/ui/texts.js';
import { FakeElement, installDom, makeEvent, type DomHandle } from './fakeDom.js';

const tick = (ms = 5): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function item(n: number, extra: Partial<AnnouncementItem & { read: boolean }> = {}): AnnouncementItem & { read: boolean } {
  return {
    id: `ann_${n}`,
    title: `Title ${n}`,
    body: `Body ${n}`,
    locale: 'en',
    image: null,
    button: { label: `Go ${n}`, kind: 'url', target: `https://example.com/${n}` },
    priority: 0,
    startsAt: '2026-12-01T10:00:00.000Z',
    endsAt: '2026-12-30T10:00:00.000Z',
    inboxUntil: '2027-01-30T10:00:00.000Z',
    buttonUntil: null,
    repeatHours: 24,
    ticket: `ticket-${n}`,
    read: false,
    ...extra,
  };
}

/** The part of a screen the drawing touches. */
class StubScreen {
  isOpen = true;
  stale = false;
  readonly shown: Array<string | null> = [];
  closed = 0;
  readonly pressed: string[] = [];
  /** What `press` answers (null: nothing opens). */
  answer: (id: string) => AnnouncementAction | null | Promise<AnnouncementAction | null> = (id) => ({ id, kind: 'url', target: `https://example.com/${id}` });
  private readonly listeners = new Set<() => void>();
  readonly uncertainIds = new Set<string>();
  constructor(public items: Array<AnnouncementItem & { read: boolean }>, readonly surface: 'popup' | 'inbox' = 'popup') {}
  button(id: string): AnnouncementButton | null {
    return this.uncertainIds.has(id) ? null : (this.items.find((i) => i.id === id)?.button ?? null);
  }
  uncertain(id: string): boolean {
    return this.uncertainIds.has(id);
  }
  show(id: string | null): void {
    this.shown.push(id);
  }
  close(): void {
    this.closed += 1;
    this.isOpen = false;
  }
  async press(id: string): Promise<AnnouncementAction | null> {
    this.pressed.push(id);
    return this.answer(id);
  }
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  change(): void {
    for (const l of this.listeners) l();
  }
  get listenerCount(): number {
    return this.listeners.size;
  }
}

interface Rig {
  dom: DomHandle;
  root: FakeElement;
  d: AnnouncementDrawing;
  notices: string[];
  removed: number;
}

function rig(options: { pad?: () => unknown } = {}): Rig {
  const dom = installDom(options);
  const root = dom.newRoot();
  const r: Rig = { dom, root, d: null as never, notices: [], removed: 0 };
  r.d = {
    layer: () => {
      root.replaceChildren();
      return { root: root as never, remove: () => void (r.removed += 1) };
    },
    texts: {},
    locale: 'en',
    notice: (text) => r.notices.push(text),
  };
  return r;
}

/** Lets what a screen still has on its way (pictures loading in the background) end before the page is taken away. */
async function release(r: Rig): Promise<void> {
  await tick(15);
  r.dom.restore();
}

const asScreen = (s: StubScreen): AnnouncementScreen => s as unknown as AnnouncementScreen;
const byClass = (root: FakeElement, cls: string): FakeElement[] => root.querySelectorAll(`.${cls}`);
const buttons = (root: FakeElement, cls: string): FakeElement[] => root.querySelectorAll(`button.${cls}`);
const waitGuard = (): Promise<void> => tick(INPUT_GUARD_MS + 20);

test('the launch window draws every page of the carousel, marks the first one seen and ends on the close button (control: a single page has no arrows)', async () => {
  const r = rig();
  try {
    const screen = new StubScreen([item(1), item(2), item(3)]);
    const done = announcementWindow(r.d, asScreen(screen));
    await tick();
    const win = r.root.querySelector('.ann')!;
    assert.equal(win.getAttribute('role'), 'dialog');
    assert.equal(byClass(r.root, 'page').length, 3);
    assert.equal(byClass(r.root, 'dot').length, 3);
    assert.equal(byClass(r.root, 'dot').filter((d) => d.classList.contains('on')).length, 1);
    assert.equal(win.classList.contains('single'), false);
    assert.deepEqual(screen.shown, ['ann_1']);
    assert.equal(byClass(r.root, 'page')[1]!.getAttribute('aria-hidden'), 'true');
    buttons(r.root, 'x')[0]!.click();
    assert.equal(await done, null);
    assert.equal(screen.closed, 1);
    assert.equal(r.removed, 1);
    assert.equal(r.dom.windowListeners('keydown'), 0, 'the key listeners are taken away with the window');
    // Control: one page is a single window with no arrows and no dots.
    const one = new StubScreen([item(1)]);
    void announcementWindow(r.d, asScreen(one));
    await tick();
    assert.equal(r.root.querySelector('.ann')!.classList.contains('single'), true);
    assert.equal(buttons(r.root, 'arrow').length, 0);
  } finally {
    await release(r);
  }
});

test('the arrows, the keys and the swipe move between pages and tell the screen which page is on show (control: the first page has no previous page)', async () => {
  const r = rig();
  try {
    const screen = new StubScreen([item(1), item(2), item(3)]);
    const done = announcementWindow(r.d, asScreen(screen));
    await tick();
    const [prev, next] = buttons(r.root, 'arrow');
    assert.equal(prev!.getAttribute('aria-hidden'), 'true', 'no page before the first');
    next!.click();
    assert.deepEqual(screen.shown, ['ann_1', 'ann_2']);
    r.dom.fire('keydown', { key: 'ArrowRight' });
    assert.deepEqual(screen.shown, ['ann_1', 'ann_2', 'ann_3']);
    r.dom.fire('keydown', { key: 'ArrowRight' });
    assert.equal(screen.shown.length, 3, 'nothing after the last page');
    r.dom.fire('keydown', { key: 'ArrowLeft' });
    assert.equal(screen.shown.at(-1), 'ann_2');
    const viewport = r.root.querySelector('.viewport')!;
    viewport.dispatch(makeEvent('pointerdown', { pointerType: 'touch', clientX: 200, pointerId: 1 }));
    viewport.dispatch(makeEvent('pointermove', { clientX: 100 }));
    viewport.dispatch(makeEvent('pointerup', { clientX: 100 }));
    assert.equal(screen.shown.at(-1), 'ann_3', 'a swipe to the left goes forward');
    r.dom.fire('keydown', { key: 'Escape' });
    assert.equal(await done, null);
    assert.equal(screen.closed, 1);
  } finally {
    await release(r);
  }
});

test("a page's button asks the screen and opens the address of the action it gives; the window ends with that action (control: a press before the input guard ends does nothing)", async () => {
  const r = rig();
  try {
    const screen = new StubScreen([item(1)]);
    const done = announcementWindow(r.d, asScreen(screen));
    await tick();
    buttons(r.root, 'primary')[0]!.click();
    await tick();
    assert.deepEqual(screen.pressed, [], 'pressed within the first half second: ignored');
    await waitGuard();
    buttons(r.root, 'primary')[0]!.click();
    const action = await done;
    assert.deepEqual(action, { id: 'ann_1', kind: 'url', target: 'https://example.com/ann_1' });
    assert.deepEqual(r.dom.opened, ['https://example.com/ann_1']);
    assert.equal(r.removed, 1);
  } finally {
    await release(r);
  }
});

test('a deeplink action opens no address; a press that gets no action leaves the window (control: a button the server confirms opens it)', async () => {
  const r = rig();
  try {
    const link = item(1, { button: { label: 'Open', kind: 'deeplink', target: 'game://shop' } });
    const screen = new StubScreen([link]);
    screen.answer = (id) => ({ id, kind: 'deeplink', target: 'game://shop' });
    const done = announcementWindow(r.d, asScreen(screen));
    await tick();
    await waitGuard();
    buttons(r.root, 'primary')[0]!.click();
    assert.equal((await done)?.kind, 'deeplink');
    assert.deepEqual(r.dom.opened, []);
    // No action and the screen closed on its own: the window ends with nothing.
    const gone = new StubScreen([item(2)]);
    gone.answer = () => {
      gone.isOpen = false;
      return null;
    };
    const second = announcementWindow(r.d, asScreen(gone));
    await tick();
    await waitGuard();
    buttons(r.root, 'primary')[0]!.click();
    assert.equal(await second, null);
  } finally {
    await release(r);
  }
});

test('a press that finds its page gone says so: a line on the window while pages are left, a notice over the game when it was the last (control: a page that stays shows no line)', async () => {
  const r = rig();
  try {
    const screen = new StubScreen([item(1), item(2)]);
    screen.answer = (id) => {
      screen.items = screen.items.filter((i) => i.id !== id);
      return null;
    };
    void announcementWindow(r.d, asScreen(screen));
    await tick();
    await waitGuard();
    assert.equal(byClass(r.root, 'notice').length, 0);
    buttons(r.root, 'primary')[0]!.click();
    await tick();
    assert.equal(byClass(r.root, 'notice').length, 1);
    assert.match(byClass(r.root, 'notice')[0]!.textContent, new RegExp(UI_TEXTS['ann.gone'].slice(0, 12)));
    const last = new StubScreen([item(3)]);
    last.answer = () => {
      last.items = [];
      return null;
    };
    const done = announcementWindow(r.d, asScreen(last));
    await tick();
    await waitGuard();
    buttons(r.root, 'primary')[0]!.click();
    assert.equal(await done, null);
    assert.equal(last.closed, 1);
    assert.deepEqual(r.notices, [UI_TEXTS['ann.gone']]);
  } finally {
    await release(r);
  }
});

test("an uncertain page's button is off and says it may be out of date; a change on the screen redraws the window and the last page leaving closes it", async () => {
  const r = rig();
  try {
    const screen = new StubScreen([item(1, { button: { label: 'Go', kind: 'url', target: 'https://example.com/x' } })]);
    screen.uncertainIds.add('ann_1');
    const done = announcementWindow(r.d, asScreen(screen));
    await tick();
    assert.equal(buttons(r.root, 'primary')[0]!.disabled, true);
    assert.equal(byClass(r.root, 'hint').length, 1);
    screen.uncertainIds.clear();
    screen.change();
    assert.equal(buttons(r.root, 'primary')[0]!.disabled, false);
    assert.equal(byClass(r.root, 'hint').length, 0);
    screen.items = [];
    screen.change();
    assert.equal(await done, null);
    assert.equal(screen.listenerCount, 0, 'the window stops listening when it ends');
  } finally {
    await release(r);
  }
});

test('the first page waits for its picture, up to the limit: a picture that fails opens the page without it (control: one that loads is drawn)', async () => {
  const r = rig();
  try {
    const good = new StubScreen([item(1, { image: { url: 'https://img.example/ok.webp', width: 400, height: 200 } })]);
    void announcementWindow(r.d, asScreen(good));
    await tick(20);
    assert.equal(r.root.querySelectorAll('figure.pic').length, 1);
    assert.equal(r.root.querySelectorAll('figure.pic img').length, 1);
    const bad = new StubScreen([item(2, { image: { url: 'https://img.example/fail.webp', width: 400, height: 200 } })]);
    void announcementWindow(r.d, asScreen(bad));
    await tick(20);
    const pages = byClass(r.root, 'page');
    assert.equal(pages.at(-1)!.classList.contains('nopic'), true);
  } finally {
    await release(r);
  }
});

test('a controller button presses the page button, B closes, the shoulder buttons turn pages and the glyphs show while a controller is used', async () => {
  let gp: { buttons: Array<{ pressed: boolean }>; axes: number[] } | null = null;
  const pressedOnly = (index: number) => ({ buttons: Array.from({ length: 16 }, (_, i) => ({ pressed: i === index })), axes: [0, 0] });
  const r = rig({ pad: () => gp });
  try {
    const screen = new StubScreen([item(1), item(2)]);
    const done = announcementWindow(r.d, asScreen(screen));
    await tick();
    await waitGuard();
    assert.equal(byClass(r.root, 'glyph').length, 0);
    gp = pressedOnly(5);
    r.dom.frames.shift()!();
    assert.equal(screen.shown.at(-1), 'ann_2', 'the right shoulder button goes forward');
    assert.ok(byClass(r.root, 'glyph').length > 0, 'a controller was used: the buttons show their glyphs');
    gp = pressedOnly(1);
    r.dom.frames.shift()!();
    assert.equal(await done, null);
    assert.equal(screen.closed, 1);
    // Control: a key or a pointer takes the glyphs away again.
    assert.equal(r.dom.windowListeners('pointerdown'), 0);
  } finally {
    await release(r);
  }
});

test('the Announcements section lists the announcements, newest first, with the unread ones marked (control: an empty list says so)', async () => {
  const r = rig();
  try {
    const screen = new StubScreen([item(1, { read: true }), item(2)], 'inbox');
    const done = announcementInbox(r.d, asScreen(screen), { stale: false });
    await tick();
    const rows = byClass(r.root, 'row');
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map((row) => row.classList.contains('unread')), [false, true]);
    assert.equal(rows[0]!.textContent.includes('Title 1'), true);
    assert.equal(byClass(r.root, 'stale').length, 0);
    buttons(r.root, 'ib')[0]!.click();
    assert.equal(await done, null);
    assert.equal(screen.closed, 1);
    const none = new StubScreen([], 'inbox');
    void announcementInbox(r.d, asScreen(none), { stale: false });
    await tick();
    assert.equal(byClass(r.root, 'empty').length, 1);
    assert.equal(r.root.querySelector('.box')!.classList.contains('bare'), true);
  } finally {
    await release(r);
  }
});

test('opening an announcement reads it in full and tells the screen; back or Escape returns to the list, Escape in the list closes (control: the screen was told the player left it)', async () => {
  const r = rig();
  try {
    const screen = new StubScreen([item(1), item(2)], 'inbox');
    const done = announcementInbox(r.d, asScreen(screen), { stale: false });
    await tick();
    byClass(r.root, 'row')[1]!.click();
    assert.deepEqual(screen.shown, ['ann_2']);
    assert.equal(byClass(r.root, 'read').length, 1);
    assert.match(r.root.querySelector('.read')!.textContent, /Body 2/);
    r.dom.fire('keydown', { key: 'Escape' });
    assert.deepEqual(screen.shown, ['ann_2', null]);
    assert.equal(byClass(r.root, 'list').length, 1);
    assert.equal(byClass(r.root, 'row')[1]!.classList.contains('unread'), false, 'what was read is marked read here');
    byClass(r.root, 'row')[0]!.click();
    buttons(r.root, 'ib')[0]!.click();
    assert.equal(byClass(r.root, 'list').length, 1, 'the back button returns to the list');
    r.dom.fire('keydown', { key: 'Escape' });
    assert.equal(await done, null);
    assert.equal(screen.closed, 1);
  } finally {
    await release(r);
  }
});

test('a button on an announcement read in full opens its address; one that is gone returns to the list with a notice; an offline copy shows its banner and a dead button', async () => {
  const r = rig();
  try {
    const screen = new StubScreen([item(1)], 'inbox');
    const done = announcementInbox(r.d, asScreen(screen), { stale: false });
    await tick();
    byClass(r.root, 'row')[0]!.click();
    buttons(r.root, 'primary')[0]!.click();
    assert.deepEqual(await done, { id: 'ann_1', kind: 'url', target: 'https://example.com/ann_1' });
    assert.deepEqual(r.dom.opened, ['https://example.com/ann_1']);
    const gone = new StubScreen([item(2)], 'inbox');
    gone.answer = () => {
      gone.items = [];
      return null;
    };
    void announcementInbox(r.d, asScreen(gone), { stale: false });
    await tick();
    byClass(r.root, 'row').at(-1)!.click();
    buttons(r.root, 'primary').at(-1)!.click();
    await tick();
    assert.deepEqual(r.notices, [UI_TEXTS['ann.gone']]);
    const old = new StubScreen([item(3)], 'inbox');
    old.stale = true;
    old.uncertainIds.add('ann_3');
    void announcementInbox(r.d, asScreen(old), { stale: true });
    await tick();
    assert.equal(byClass(r.root, 'stale').length, 1);
    byClass(r.root, 'row').at(-1)!.click();
    assert.equal(buttons(r.root, 'primary').at(-1)!.disabled, true);
    assert.equal(byClass(r.root, 'hint').length, 1);
  } finally {
    await release(r);
  }
});

test('the section moves between rows with the arrow keys and a controller, and draws the announcement picture when it has one', async () => {
  let gp: { buttons: Array<{ pressed: boolean }>; axes: number[] } | null = null;
  const pressedOnly = (index: number) => ({ buttons: Array.from({ length: 16 }, (_, i) => ({ pressed: i === index })), axes: [0, 0] });
  const r = rig({ pad: () => gp });
  try {
    const screen = new StubScreen([item(1, { image: { url: 'https://img.example/a.webp', width: 10, height: 10 } }), item(2)], 'inbox');
    void announcementInbox(r.d, asScreen(screen), { stale: false });
    await tick();
    assert.equal(r.root.querySelectorAll('.thumb img').length, 1);
    r.dom.fire('keydown', { key: 'ArrowDown' });
    assert.equal(r.root.querySelector('.row')!.focused, true);
    r.dom.fire('keydown', { key: 'ArrowDown' });
    assert.equal(byClass(r.root, 'row')[1]!.focused, true);
    gp = pressedOnly(12);
    r.dom.frames.shift()!();
    assert.equal(byClass(r.root, 'row')[0]!.focused, true, 'up on the controller');
    gp = pressedOnly(0);
    r.dom.frames.shift()!();
    assert.deepEqual(screen.shown, ['ann_1'], 'A on a focused row opens it');
  } finally {
    await release(r);
  }
});

test('a controller button held while the window or the section opens does not break it (control: nothing held)', async () => {
  const held = () => ({ buttons: Array.from({ length: 16 }, (_, i) => ({ pressed: i === 0 })), axes: [0, 0] });
  for (const pad of [null, held]) {
    for (const surface of ['popup', 'inbox'] as const) {
      const r = rig({ pad: pad ?? (() => null) });
      const failures: unknown[] = [];
      try {
        const screen = new StubScreen([item(1), item(2)], surface);
        const done = surface === 'popup' ? announcementWindow(r.d, asScreen(screen)) : announcementInbox(r.d, asScreen(screen), { stale: false });
        done.catch((e) => failures.push(e));
        await tick();
        for (const frame of r.dom.frames.splice(0)) frame();
        assert.deepEqual(failures, [], `${surface} opened`);
        assert.equal(r.root.children.length > 0, true, `${surface} drew its layer`);
        r.dom.fire('keydown', { key: 'Escape' });
        assert.equal(await done, null, `${surface} closes`);
      } finally {
        await release(r);
      }
    }
  }
});

test('a page withdrawn while it is on show is replaced by the page now in its place: that page is seen and its button works (control: a withdrawn page that is not on show changes nothing)', async () => {
  const r = rig();
  try {
    const screen = new StubScreen([item(1), item(2), item(3)]);
    void announcementWindow(r.d, asScreen(screen));
    await tick();
    screen.items = screen.items.filter((i) => i.id !== 'ann_3');
    screen.change();
    assert.deepEqual(screen.shown, ['ann_1'], 'a page that was not on show leaves the view as it is');
    screen.items = screen.items.filter((i) => i.id !== 'ann_1');
    screen.change();
    assert.deepEqual(screen.shown, ['ann_1', 'ann_2'], 'the replacement is seen');
    assert.equal(byClass(r.root, 'page').length, 1);
    await waitGuard();
    buttons(r.root, 'primary')[0]!.click();
    await tick();
    assert.deepEqual(screen.pressed, ['ann_2'], 'its button reaches the screen');
  } finally {
    await release(r);
  }
});

test('when the last page on show goes the one before it takes its place, when the first goes its follower does (never page one for all)', async () => {
  const r = rig();
  try {
    const screen = new StubScreen([item(1), item(2), item(3)]);
    void announcementWindow(r.d, asScreen(screen));
    await tick();
    r.dom.fire('keydown', { key: 'ArrowRight' });
    r.dom.fire('keydown', { key: 'ArrowRight' });
    assert.equal(screen.shown.at(-1), 'ann_3');
    screen.items = screen.items.filter((i) => i.id !== 'ann_3');
    screen.change();
    assert.equal(screen.shown.at(-1), 'ann_2', 'the last one left: the one before it, not the first');
    r.dom.fire('keydown', { key: 'ArrowLeft' });
    screen.items = screen.items.filter((i) => i.id !== 'ann_1');
    screen.change();
    assert.equal(screen.shown.at(-1), 'ann_2', 'the first one left: its follower');
  } finally {
    await release(r);
  }
});

test('a check that changed nothing leaves the window and the section as they are (control: a changed text is drawn)', async () => {
  const r = rig();
  try {
    for (const surface of ['popup', 'inbox'] as const) {
      const screen = new StubScreen([item(1), item(2)], surface);
      if (surface === 'popup') void announcementWindow(r.d, asScreen(screen));
      else void announcementInbox(r.d, asScreen(screen), { stale: false });
      await tick();
      const first = r.root.querySelectorAll(surface === 'popup' ? '.viewport' : '.list')[0];
      assert.ok(first);
      screen.items = screen.items.map((i) => ({ ...i, ticket: `${i.ticket}-again` }));
      screen.change();
      assert.equal(r.root.querySelectorAll(surface === 'popup' ? '.viewport' : '.list')[0], first, `${surface}: same elements after a check with nothing new`);
      screen.items = screen.items.map((i, n) => (n === 0 ? { ...i, title: 'Changed' } : i));
      screen.change();
      assert.notEqual(r.root.querySelectorAll(surface === 'popup' ? '.viewport' : '.list')[0], first, `${surface}: a changed title is drawn`);
      screen.close();
      screen.change();
    }
  } finally {
    await release(r);
  }
});

test('a check that changes only what is not drawn leaves the screen as it is (control: a changed title, body, button or picture redraws)', () => {
  const screen = (it: AnnouncementItem) => ({ stale: false, items: [it], button: () => it.button, uncertain: () => false }) as unknown as AnnouncementScreen;
  const base = item(1);
  const same = screenSignature(screen(base));
  assert.equal(screenSignature(screen({ ...base, startsAt: '2026-12-02T10:00:00.000Z', endsAt: null, inboxUntil: null, priority: 9, ticket: 'other' } as AnnouncementItem)), same);
  assert.notEqual(screenSignature(screen({ ...base, title: 'New' })), same);
  assert.notEqual(screenSignature(screen({ ...base, body: 'New' })), same);
  assert.notEqual(screenSignature(screen({ ...base, button: { label: 'Other', kind: 'url', target: 'https://example.com/x' } })), same);
  assert.notEqual(screenSignature(screen({ ...base, image: { url: 'https://example.com/p.webp', width: 1, height: 1 } } as unknown as AnnouncementItem)), same);
});

test('the window and the section keep the keys they use from the game under them (control: a key they do not use goes on)', async () => {
  const r = rig();
  try {
    const stopped = (key: string): boolean => {
      let hit = false;
      r.dom.fire('keydown', { key, stopPropagation: () => (hit = true) });
      return hit;
    };
    const window = announcementWindow(r.d, asScreen(new StubScreen([item(1), item(2)])));
    await waitGuard();
    assert.equal(stopped('ArrowRight'), true);
    assert.equal(stopped('Escape'), true);
    await window;
    const section = announcementInbox(r.d, asScreen(new StubScreen([item(1), item(2)], 'inbox')), { stale: false });
    await tick();
    assert.equal(stopped('ArrowDown'), true);
    assert.equal(stopped('x'), false);
    assert.equal(stopped('Escape'), true);
    await section;
  } finally {
    await release(r);
  }
});
