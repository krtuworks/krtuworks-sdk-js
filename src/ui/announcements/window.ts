import type { AnnouncementAction, AnnouncementItem, AnnouncementScreen } from '../../announcements.js';
import { textFor, type UiTextKey } from '../texts.js';
import { ICON, INPUT_GUARD_MS, Input, Pictures, buttonBody, fit, h, openTarget, picture, screenSignature, trap, type AnnouncementDrawing, type El } from './draw.js';

/**
 * The launch window on an open screen: one window, its pages a carousel (arrows, dots, swipe, ←/→, LB/RB), one
 * close (×, Esc, B), each page's one button (click, Enter, A). Resolves with the action of the pressed button,
 * or null when the player closed it or its pages left.
 */
export async function announcementWindow(d: AnnouncementDrawing, screen: AnnouncementScreen): Promise<AnnouncementAction | null> {
  const view = new WindowView(d, screen);
  await view.pictures.first(screen.items[0]);
  if (!screen.isOpen || !screen.items.length) return null;
  return view.open();
}

class WindowView {
  readonly pictures = new Pictures(() => this.draw());
  private readonly t = (key: UiTextKey, vars?: Record<string, string>) => textFor(this.d.texts, key, vars);
  private root!: ShadowRoot;
  private remove!: () => void;
  private win!: El;
  private openedAt = 0;
  private current = '';
  /** Where the page on show was in the list: a page that is withdrawn is replaced by the one now in its place. */
  private at = 0;
  private drawnSignature = '';
  private busy: string | null = null;
  private notice: string | null = null;
  private settle: (a: AnnouncementAction | null) => void = () => undefined;
  private input!: Input;
  private stopChange: () => void = () => undefined;

  constructor(
    private readonly d: AnnouncementDrawing,
    private readonly screen: AnnouncementScreen,
  ) {}

  /** Puts the window on the page and shows the first page; resolves when it ends. */
  open(): Promise<AnnouncementAction | null> {
    const { root, remove } = this.d.layer();
    this.root = root;
    this.remove = remove;
    this.win = h('section', { className: 'ann', role: 'dialog', 'aria-modal': 'true', 'aria-roledescription': 'carousel', 'aria-label': this.t('ann.title'), tabindex: '-1' });
    root.append(h('div', { className: 'kw backdrop' }, this.win));
    this.openedAt = performance.now();
    this.current = this.screen.items[0]!.id;
    const done = new Promise<AnnouncementAction | null>((resolve) => (this.settle = resolve));
    window.addEventListener('keydown', this.onKey, true);
    this.input = new Input(() => this.draw(), { a: () => void this.press(), b: this.close, left: () => this.go(this.index() - 1), right: () => this.go(this.index() + 1) });
    this.stopChange = this.screen.onChange(() => {
      if (!this.screen.isOpen) return;
      if (!this.screen.items.length) return this.close();
      this.settleCurrent();
      // A check that found nothing changed leaves the window as it is (the page's scroll and the focus stay).
      if (screenSignature(this.screen) !== this.drawnSignature) this.draw();
    });
    this.draw();
    // The first page is on the screen now: only now is it seen.
    this.screen.show(this.current);
    this.win.focus({ preventScroll: true });
    return done;
  }

  private index(): number {
    return Math.max(0, this.screen.items.findIndex((i) => i.id === this.current));
  }

  /** The page on show was withdrawn: the one that takes its place is on show now, so it is seen, its button works and it is counted. */
  private settleCurrent(): void {
    const items = this.screen.items;
    if (!items.length || items.some((i) => i.id === this.current)) return;
    this.current = items[Math.min(items.length - 1, this.at)]!.id;
    this.screen.show(this.current);
  }

  private finish(action: AnnouncementAction | null): void {
    this.stopChange();
    this.input.stop();
    window.removeEventListener('keydown', this.onKey, true);
    this.remove();
    this.settle(action);
  }

  private readonly close = (): void => {
    this.screen.close();
    this.finish(null);
  };

  private async press(): Promise<void> {
    const { screen } = this;
    const item = screen.items[this.index()];
    if (!item || this.busy || !screen.button(item.id) || performance.now() - this.openedAt < INPUT_GUARD_MS) return;
    this.busy = item.id;
    this.draw();
    const action = await screen.press(item.id);
    this.busy = null;
    if (action) {
      openTarget(action);
      return this.finish(action);
    }
    if (!screen.isOpen) return this.finish(null);
    if (!screen.items.some((i) => i.id === item.id)) {
      if (!screen.items.length) {
        screen.close();
        this.finish(null);
        this.d.notice(this.t('ann.gone'));
        return;
      }
      this.notice = this.t('ann.gone');
    }
    this.draw();
  }

  private go(to: number): void {
    const items = this.screen.items;
    if (to < 0 || to >= items.length || items[to]!.id === this.current) return;
    this.current = items[to]!.id;
    this.notice = null;
    this.screen.show(this.current);
    this.draw();
  }

  private draw(): void {
    const { screen, win, t } = this;
    const items = screen.items;
    if (!items.length) return;
    this.settleCurrent();
    const at = this.index();
    this.at = at;
    this.drawnSignature = screenSignature(screen);
    const pad = this.input.pad;
    win.replaceChildren();
    win.classList.toggle('single', items.length === 1);
    win.classList.toggle('pad', pad);
    const x = h('button', { type: 'button', className: 'x', 'aria-label': t('ann.close'), html: pad ? '<span class="glyph">B</span>' : ICON.close, onclick: this.close });
    const viewport = h('div', { className: 'viewport' });
    const track = h('div', { className: 'track', style: `transform:translateX(${-at * 100}%)` });
    items.forEach((item, i) => track.append(this.pageOf(item, i, at, items.length, pad)));
    viewport.append(track);
    win.append(x, viewport);
    if (this.notice) win.append(h('div', { className: 'notice', role: 'status', html: ICON.gone }, this.notice));
    if (items.length > 1) {
      win.append(this.navOf(items.length, at, pad));
      this.swipe(viewport, track);
    }
    fit(win, viewport);
  }

  private pageOf(item: AnnouncementItem, i: number, at: number, total: number, pad: boolean): El {
    const { screen, t } = this;
    const pic = picture(item, this.pictures.of(item));
    const page = h('article', { className: pic ? 'page' : 'page nopic', 'aria-roledescription': 'slide', 'aria-label': t('ann.page', { n: String(i + 1), total: String(total) }), inert: i !== at, 'aria-hidden': i !== at ? 'true' : null });
    page.append(...[pic, h('div', { className: 'text' }, h('h2', { text: item.title }), h('p', { className: 'body', text: item.body }))].filter(Boolean) as Node[]);
    const button = screen.button(item.id) ?? (screen.uncertain(item.id) ? item.button : null);
    if (button) {
      const off = screen.uncertain(item.id);
      const isBusy = this.busy === item.id;
      const b = h('button', { type: 'button', className: isBusy ? 'primary busy' : 'primary', disabled: off, 'aria-busy': isBusy ? 'true' : null, onclick: () => void this.press() }, ...buttonBody(button.label, button.kind, pad, isBusy));
      page.append(h('div', { className: 'act' }, b, off ? h('p', { className: 'hint', text: t('ann.stale') }) : null));
    }
    return page;
  }

  private navOf(total: number, at: number, pad: boolean): El {
    const { t } = this;
    const arrow = (label: UiTextKey, glyph: string, icon: string, hidden: boolean, delta: number) =>
      h('button', { type: 'button', className: 'arrow', 'aria-label': t(label), html: pad ? `<span class="glyph">${glyph}</span>` : icon, 'aria-hidden': hidden ? 'true' : null, tabindex: hidden ? '-1' : null, onclick: () => this.go(this.index() + delta) });
    const prev = arrow('ann.previous', 'LB', ICON.prev, at === 0, -1);
    const next = arrow('ann.next', 'RB', ICON.next, at === total - 1, 1);
    return h('div', { className: 'nav' }, prev, h('div', { className: 'dots', 'aria-hidden': 'true' }, ...Array.from({ length: total }, (_, i) => h('span', { className: i === at ? 'dot on' : 'dot' }))), next);
  }

  private swipe(viewport: El, track: El): void {
    let start: { x: number; at: number } | null = null;
    viewport.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse') return;
      start = { x: e.clientX, at: performance.now() };
      track.classList.add('drag');
      viewport.setPointerCapture(e.pointerId);
    });
    viewport.addEventListener('pointermove', (e) => {
      if (!start) return;
      track.style.transform = `translateX(calc(${-this.index() * 100}% + ${e.clientX - start.x}px))`;
    });
    const end = (e: PointerEvent) => {
      if (!start) return;
      const dx = e.clientX - start.x;
      const fast = Math.abs(dx) / (performance.now() - start.at) > 0.5;
      track.classList.remove('drag');
      start = null;
      if (dx < -60 || (fast && dx < -20)) this.go(this.index() + 1);
      else if (dx > 60 || (fast && dx > 20)) this.go(this.index() - 1);
      else track.style.transform = `translateX(${-this.index() * 100}%)`;
    };
    viewport.addEventListener('pointerup', end);
    viewport.addEventListener('pointercancel', end);
  }

  /** In the capture phase, and the keys the window uses stop here: the game under it never sees an arrow that turned a page. */
  private readonly onKey = (e: KeyboardEvent): void => {
    if (e.key === 'ArrowRight') {
      this.go(this.index() + 1);
      e.preventDefault();
    } else if (e.key === 'ArrowLeft') {
      this.go(this.index() - 1);
      e.preventDefault();
    } else if (e.key === 'Escape') this.close();
    else if (e.key === 'Enter') {
      const active = this.root.activeElement as El | null;
      if (active && active.tagName === 'BUTTON') return;
      void this.press();
    } else if (e.key === 'Tab') trap(e, this.root, this.win);
    else return;
    e.stopPropagation();
  };
}
