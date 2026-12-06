import type { AnnouncementAction, AnnouncementItem, AnnouncementScreen, InboxAnnouncement } from '../announcements.js';
import { textFor, type UiTextKey, type UiTexts } from './texts.js';
import { c, u } from './units.js';

/** The launch window (a carousel of pages) and the "Announcements" section, drawn on the page. */
export const ANNOUNCEMENT_CSS = `
.ann { position: relative; box-sizing: border-box; width: min(${u(400)}, 100%); max-height: calc(100dvh - ${u(32)}); display: flex; flex-direction: column; background: ${c('surface')}; border: 1px solid ${c('line')}; border-radius: var(--kw-radius, ${u(18)}); box-shadow: ${c('shadow')}; overflow: hidden; }
.ann .viewport { flex: none; display: flex; overflow: hidden; touch-action: pan-y; transition: height .3s cubic-bezier(.2,.7,.2,1); }
.ann .track { display: flex; align-items: flex-start; width: 100%; height: 100%; transition: transform .3s cubic-bezier(.2,.7,.2,1); }
.ann .track.drag { transition: none; }
.ann .page { flex: 0 0 100%; min-width: 0; max-height: 100%; display: flex; flex-direction: column; min-height: 0; }
.ann .pic, .box .pic { flex: none; position: relative; margin: 0; width: 100%; max-height: 32dvh; overflow: hidden; background: ${c('raised')}; }
.ann .pic img, .box .pic img { display: block; width: 100%; height: 100%; object-fit: cover; }
.ann .pic.loading, .box .pic.loading { background: linear-gradient(100deg, ${c('sk')} 30%, ${c('sk-hi')} 50%, ${c('sk')} 70%); background-size: 300% 100%; animation: kw-sk 1.3s linear infinite; }
@keyframes kw-sk { from { background-position: 100% 0; } to { background-position: -50% 0; } }
.ann .text { flex: 0 1 auto; min-height: 0; overflow: auto; padding: ${u(20)} ${u(24)} ${u(4)}; }
.ann .text.scrolls { -webkit-mask-image: linear-gradient(#000 calc(100% - ${u(28)}), transparent); mask-image: linear-gradient(#000 calc(100% - ${u(28)}), transparent); padding-bottom: ${u(20)}; }
.ann .page.nopic .text { padding-top: ${u(24)}; }
.ann .page.nopic h2 { padding-right: ${u(40)}; }
.ann h2, .box h2 { font-size: ${u(20)}; line-height: 1.25; font-weight: 650; letter-spacing: -.012em; margin: 0 0 ${u(8)}; color: ${c('text')}; }
.ann .body, .box .body { margin: 0; white-space: pre-line; overflow-wrap: anywhere; color: ${c('text')}; font-size: ${u(15)}; }
.ann .act { flex: none; padding: ${u(14)} ${u(24)} 0; }
.ann.single .act { padding-bottom: ${u(24)}; }
.ann.single .page:not(:has(.act)) .text { padding-bottom: ${u(24)}; }
.ann:not(.single) .page:not(:has(.act)) .text { padding-bottom: ${u(6)}; }
.ann .primary, .box .primary { position: relative; min-height: ${u(48)}; font-size: ${u(15.5)}; }
.ann .primary:disabled, .box .primary:disabled { opacity: 1; background: ${c('raised')}; color: ${c('muted')}; }
.ann .primary.busy > :not(.spin), .box .primary.busy > :not(.spin) { visibility: hidden; }
.ann .spin, .box .spin { position: absolute; left: 50%; top: 50%; width: ${u(20)}; height: ${u(20)}; margin: ${u(-10)} 0 0 ${u(-10)}; border-radius: 50%; border: ${u(2.5)} solid currentColor; border-right-color: transparent; animation: kw-spin .8s linear infinite; box-sizing: border-box; }
@keyframes kw-spin { to { transform: rotate(360deg); } }
.ann .hint, .box .hint { margin: ${u(8)} 0 0; color: ${c('muted')}; font-size: ${u(14)}; text-align: center; }
.ann .x { position: absolute; top: ${u(12)}; right: ${u(12)}; z-index: 2; width: ${u(38)}; min-height: 0; height: ${u(38)}; padding: 0; border-radius: 50%; border: 1px solid ${c('line')}; background: ${c('chip')}; color: ${c('text')}; box-shadow: 0 1px ${u(4)} rgba(0,0,0,.12); }
.ann .nav { flex: none; display: flex; align-items: center; justify-content: space-between; padding: ${u(14)} ${u(12)} ${u(12)}; }
.ann .arrow { width: auto; min-width: ${u(44)}; min-height: 0; height: ${u(44)}; padding: 0 ${u(10)}; border-radius: ${u(22)}; border: 1px solid ${c('line')}; background: transparent; color: ${c('text')}; }
.ann .arrow[aria-hidden="true"] { visibility: hidden; }
.ann .x:hover, .ann .arrow:hover { background: ${c('raised')}; }
.ann .dots { display: flex; gap: ${u(6)}; }
.ann .dot { width: ${u(8)}; height: ${u(8)}; border-radius: ${u(4)}; background: ${c('dot')}; transition: width .25s, background .25s; }
.ann .dot.on { width: ${u(22)}; background: ${c('mark')}; }
.ann .notice { flex: none; display: flex; gap: ${u(10)}; align-items: center; margin: ${u(14)} ${u(16)} 0; padding: ${u(10)} ${u(14)}; border-radius: ${u(12)}; background: ${c('danger-soft')}; color: ${c('text')}; font-size: ${u(14)}; }
.ann .notice svg, .toast .gone { flex: none; color: ${c('danger')}; }
.glyph { display: inline-grid; place-items: center; min-width: ${u(28)}; height: ${u(28)}; padding: 0 ${u(8)}; box-sizing: border-box; border-radius: ${u(14)}; background: ${c('text')}; color: ${c('surface')}; font-size: ${u(14)}; font-weight: 700; letter-spacing: .02em; }
.primary .glyph { background: ${c('accent-ink')}; color: ${c('accent')}; }
.primary:disabled .glyph { background: ${c('muted')}; color: ${c('surface')}; }
.pad .arrow { border-color: transparent; padding: 0 ${u(4)}; }
.ann svg.i20, .box svg.i20 { width: ${u(20)}; height: ${u(20)}; }
.ann svg.i22 { width: ${u(22)}; height: ${u(22)}; }
.ann svg.i16, .box svg.i16 { width: ${u(16)}; height: ${u(16)}; }
.ann svg.i18, .box svg.i18 { width: ${u(18)}; height: ${u(18)}; }
.box { box-sizing: border-box; width: min(${u(500)}, 100%); min-height: min(${u(420)}, calc(100dvh - ${u(32)})); max-height: min(${u(540)}, calc(100dvh - ${u(32)})); display: flex; flex-direction: column; background: ${c('surface')}; border: 1px solid ${c('line')}; border-radius: var(--kw-radius, ${u(18)}); box-shadow: ${c('shadow')}; overflow: hidden; }
.ann:focus, .box:focus { outline: none; }
.box.bare { min-height: 0; }
.box .head { flex: none; display: flex; align-items: center; gap: ${u(6)}; min-height: ${u(64)}; padding: ${u(12)} ${u(12)} ${u(12)} ${u(24)}; border-bottom: 1px solid ${c('line')}; box-sizing: border-box; }
.box .head.sub { padding-left: ${u(12)}; }
.box .head h1 { flex: 1; margin: 0; font-size: ${u(18)}; font-weight: 650; letter-spacing: -.01em; color: ${c('text')}; }
.box .ib { width: ${u(40)}; min-height: 0; height: ${u(40)}; padding: 0; border-radius: 50%; background: transparent; color: ${c('text')}; }
.box .ib:hover { background: ${c('raised')}; }
.box .stale { flex: none; display: flex; gap: ${u(10)}; align-items: center; padding: ${u(10)} ${u(24)}; background: ${c('raised')}; color: ${c('muted')}; font-size: ${u(14)}; border-bottom: 1px solid ${c('line')}; }
.box .list { flex: 1 1 auto; min-height: 0; overflow: auto; margin: 0; padding: ${u(6)} 0; list-style: none; }
.box .row { position: relative; justify-content: flex-start; gap: ${u(14)}; width: 100%; min-height: 0; padding: ${u(12)} ${u(24)}; border: 0; border-radius: 0; background: transparent; color: ${c('text')}; font-weight: 400; text-align: left; }
.box .row:hover { background: ${c('hover')}; }
.box .row:focus-visible { outline-offset: ${u(-2)}; border-radius: ${u(10)}; }
.box .thumb { flex: none; width: ${u(72)}; height: ${u(44)}; border-radius: ${u(8)}; overflow: hidden; background: ${c('raised')}; color: ${c('muted')}; display: grid; place-items: center; }
.box .thumb img { width: 100%; height: 100%; object-fit: cover; display: block; }
.box .tt { flex: 1; min-width: 0; display: grid; gap: ${u(2)}; }
.box .tt b { font-weight: 500; font-size: ${u(15)}; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.box .row.unread .tt b { font-weight: 650; }
.box .tt small, .box time { color: ${c('muted')}; font-size: ${u(14)}; }
.box .udot { flex: none; width: ${u(9)}; height: ${u(9)}; border-radius: 50%; background: ${c('mark')}; }
.box .row:not(.unread) .udot { visibility: hidden; }
.box .empty { flex: 1; display: grid; place-items: center; color: ${c('muted')}; padding: ${u(48)} ${u(24)}; font-size: ${u(15)}; }
.box .read { flex: 1 1 auto; min-height: 0; overflow: auto; padding: 0 ${u(24)} ${u(24)}; }
.box .read .pic { margin: ${u(20)} 0 ${u(18)}; border-radius: ${u(12)}; max-height: 26dvh; }
.box .read h2 { margin-top: ${u(20)}; }
.box .read .pic + h2 { margin-top: 0; }
.box time { display: block; margin: ${u(-2)} 0 ${u(12)}; }
.box .foot { flex: none; padding: ${u(14)} ${u(24)} ${u(18)}; border-top: 1px solid ${c('line')}; }
`;

const svg = (cls: string, body: string) => `<svg class="${cls}" viewBox="0 0 24 24" aria-hidden="true">${body}</svg>`;
const ICON = {
  close: svg('i20', '<path d="M6 6l12 12M18 6L6 18" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/>'),
  prev: svg('i22', '<path d="M15 5l-7 7 7 7" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>'),
  next: svg('i22', '<path d="M9 5l7 7-7 7" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>'),
  back: svg('i20', '<path d="M15 5l-7 7 7 7" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>'),
  out: svg('i16', '<path d="M14 5h5v5M19 5l-8 8M17 14v4a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1h4" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>'),
  offline: svg('i18', '<path d="M3 3l18 18M8.5 8.6A6 6 0 0 0 6 13a4 4 0 0 0 1 7.9h10.5M12 6a6 6 0 0 1 5.8 4.6A4.5 4.5 0 0 1 21 15.5c0 1-.3 1.9-.9 2.6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>'),
  gone: svg('i18 gone', '<circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="2"/><path d="M12 7.5v5.5M12 16.4v.1" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/>'),
  megaphone: svg('i20', '<path d="M4 10v4h3l7 4V6L7 10H4zM17 9a4 4 0 0 1 0 6" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"/>'),
};

/** A press of A or Enter this soon after the window appears is ignored (a player still mashing through the splash). */
export const INPUT_GUARD_MS = 500;
/** How long the window waits for the first page's picture before it opens without it. */
export const FIRST_PICTURE_WAIT_MS = 3_000;

export interface AnnouncementDrawing {
  layer(): { root: ShadowRoot; remove(): void };
  texts: UiTexts;
  locale?: string;
  /** A short line over the game once the window closed ("no longer available" for its last page). */
  notice(text: string): void;
}

type El = HTMLElement;
function h(tag: string, props: Record<string, unknown> = {}, ...kids: Array<Node | string | null | false | undefined>): El {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'className') n.className = String(v);
    else if (k === 'html') n.innerHTML = String(v);
    else if (k === 'text') n.textContent = String(v);
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v as EventListener);
    else if (k === 'disabled' || k === 'inert') (n as unknown as Record<string, unknown>)[k] = v;
    else n.setAttribute(k, v === true ? '' : String(v));
  }
  for (const kid of kids) if (kid !== null && kid !== undefined && kid !== false) n.append(kid);
  return n;
}

/** Loads a picture; true once it is ready, false when it fails or the wait passes. */
function loadPicture(url: string, waitMs: number | null): Promise<boolean> {
  return new Promise((resolve) => {
    const img = new Image();
    const timer = waitMs === null ? null : setTimeout(() => resolve(false), waitMs);
    img.onload = () => {
      if (timer) clearTimeout(timer);
      resolve(true);
    };
    img.onerror = () => {
      if (timer) clearTimeout(timer);
      resolve(false);
    };
    img.src = url;
  });
}

type PictureState = 'ready' | 'loading' | 'failed';

/** Pictures by announcement: the first page waits up to 3 seconds, the rest load behind and redraw when ready. */
class Pictures {
  private readonly state = new Map<string, PictureState>();
  constructor(private readonly redraw: () => void) {}
  of(item: AnnouncementItem): PictureState | null {
    if (!item.image) return null;
    const known = this.state.get(item.id);
    if (known) return known;
    this.state.set(item.id, 'loading');
    void loadPicture(item.image.url, null).then((ok) => {
      this.state.set(item.id, ok ? 'ready' : 'failed');
      this.redraw();
    });
    return 'loading';
  }
  async first(item: AnnouncementItem | undefined): Promise<void> {
    if (!item?.image) return;
    this.state.set(item.id, 'loading');
    const ok = await loadPicture(item.image.url, FIRST_PICTURE_WAIT_MS);
    // Not ready in time: the page opens without it, and stays so (no jump while the player reads).
    this.state.set(item.id, ok ? 'ready' : 'failed');
  }
}

function picture(item: AnnouncementItem, state: PictureState | null): El | null {
  if (!item.image || state === null || state === 'failed') return null;
  const ratio = `${item.image.width} / ${item.image.height}`;
  if (state === 'loading') return h('figure', { className: 'pic loading', style: `aspect-ratio:${ratio}` });
  return h('figure', { className: 'pic', style: `aspect-ratio:${ratio}` }, h('img', { src: item.image.url, alt: '' }));
}

/** Controller input since the last mouse, touch or key decides whether the buttons show controller glyphs. */
class Input {
  pad = false;
  private frame = 0;
  private was: Record<string, boolean> = {};
  constructor(
    private readonly onMode: () => void,
    private readonly handlers: Partial<Record<'a' | 'b' | 'left' | 'right' | 'up' | 'down', () => void>>,
  ) {
    window.addEventListener('keydown', this.leave, true);
    window.addEventListener('pointerdown', this.leave, true);
    this.poll();
  }
  private readonly leave = () => {
    if (!this.pad) return;
    this.pad = false;
    this.onMode();
  };
  private poll = () => {
    const pads = typeof navigator !== 'undefined' && navigator.getGamepads ? Array.from(navigator.getGamepads()) : [];
    const gp = pads.find(Boolean);
    if (gp) {
      const now: Record<string, boolean> = {
        a: !!gp.buttons[0]?.pressed,
        b: !!gp.buttons[1]?.pressed,
        left: !!gp.buttons[4]?.pressed || !!gp.buttons[14]?.pressed || (gp.axes[0] ?? 0) < -0.6,
        right: !!gp.buttons[5]?.pressed || !!gp.buttons[15]?.pressed || (gp.axes[0] ?? 0) > 0.6,
        up: !!gp.buttons[12]?.pressed || (gp.axes[1] ?? 0) < -0.6,
        down: !!gp.buttons[13]?.pressed || (gp.axes[1] ?? 0) > 0.6,
      };
      const any = Object.values(now).some(Boolean);
      if (any && !this.pad) {
        this.pad = true;
        this.onMode();
      }
      for (const key of Object.keys(now)) if (now[key] && !this.was[key]) this.handlers[key as 'a']?.();
      this.was = now;
    }
    this.frame = requestAnimationFrame(this.poll);
  };
  stop(): void {
    cancelAnimationFrame(this.frame);
    window.removeEventListener('keydown', this.leave, true);
    window.removeEventListener('pointerdown', this.leave, true);
  }
}

function trap(event: KeyboardEvent, root: ShadowRoot, scope: El): void {
  const items = Array.from(scope.querySelectorAll<HTMLButtonElement>('button:not([disabled]):not([tabindex="-1"])')).filter((b) => !b.closest('[inert]'));
  if (!items.length) return;
  const i = items.indexOf(root.activeElement as HTMLButtonElement);
  if (event.shiftKey && i <= 0) {
    items[items.length - 1]!.focus();
    event.preventDefault();
  } else if (!event.shiftKey && (i === items.length - 1 || i === -1)) {
    items[0]!.focus();
    event.preventDefault();
  }
}

function openTarget(action: AnnouncementAction): void {
  if (action.kind === 'url' && /^https:\/\//.test(action.target)) window.open(action.target, '_blank', 'noopener');
}

function buttonBody(label: string, kind: 'url' | 'deeplink', pad: boolean, busy: boolean): Array<Node> {
  const out: Node[] = [];
  if (pad) out.push(h('span', { className: 'glyph', text: 'A' }));
  out.push(h('span', { className: 'lbl', text: label }));
  if (kind === 'url') out.push(h('span', { html: ICON.out, style: 'display:grid' }));
  if (busy) out.push(h('span', { className: 'spin', 'aria-hidden': 'true' }));
  return out;
}

/** The window takes the height of the page on show, up to the screen; a longer text scrolls inside its page. */
function fit(win: El, viewport: El): void {
  const page = viewport.querySelector<El>('.page:not([inert])');
  if (!page) return;
  const natural = Array.from(page.children).reduce((sum, child) => sum + (child.classList.contains('text') ? child.scrollHeight : (child as El).offsetHeight), 0);
  const others = Array.from(win.children).filter((child) => child !== viewport && getComputedStyle(child).position !== 'absolute').reduce((sum, child) => sum + (child as El).offsetHeight, 2);
  const gutter = 2 * parseFloat(getComputedStyle(win.parentElement!).paddingTop);
  viewport.style.height = `${Math.min(natural, window.innerHeight - gutter - others)}px`;
  for (const text of Array.from(viewport.querySelectorAll<El>('.text'))) text.classList.toggle('scrolls', text.scrollHeight > text.clientHeight + 1);
}

/**
 * The launch window on an open screen: one window, its pages a carousel (arrows, dots, swipe, ←/→, LB/RB), one
 * close (×, Esc, B), each page's one button (click, Enter, A). Resolves with the action of the pressed button,
 * or null when the player closed it or its pages left.
 */
export async function announcementWindow(d: AnnouncementDrawing, screen: AnnouncementScreen): Promise<AnnouncementAction | null> {
  const t = (key: UiTextKey, vars?: Record<string, string>) => textFor(d.texts, key, vars);
  let redraw: () => void = () => undefined;
  const pictures = new Pictures(() => redraw());
  await pictures.first(screen.items[0]);
  if (!screen.isOpen || !screen.items.length) return null;

  const { root, remove } = d.layer();
  const win = h('section', { className: 'ann', role: 'dialog', 'aria-modal': 'true', 'aria-roledescription': 'carousel', 'aria-label': t('ann.title'), tabindex: '-1' });
  root.append(h('div', { className: 'kw backdrop' }, win));
  const openedAt = performance.now();
  let current = screen.items[0]!.id;
  let busy: string | null = null;
  let notice: string | null = null;
  let settle: (a: AnnouncementAction | null) => void = () => undefined;
  const done = new Promise<AnnouncementAction | null>((resolve) => (settle = resolve));
  const index = () => Math.max(0, screen.items.findIndex((i) => i.id === current));

  const finish = (action: AnnouncementAction | null) => {
    stopChange();
    input.stop();
    window.removeEventListener('keydown', onKey);
    remove();
    settle(action);
  };
  const close = () => {
    screen.close();
    finish(null);
  };
  const press = async () => {
    const item = screen.items[index()];
    if (!item || busy || !screen.button(item.id) || performance.now() - openedAt < INPUT_GUARD_MS) return;
    busy = item.id;
    draw();
    const action = await screen.press(item.id);
    busy = null;
    if (action) {
      openTarget(action);
      return finish(action);
    }
    if (!screen.isOpen) return finish(null);
    if (!screen.items.some((i) => i.id === item.id)) {
      if (!screen.items.length) {
        screen.close();
        finish(null);
        d.notice(t('ann.gone'));
        return;
      }
      notice = t('ann.gone');
    }
    draw();
  };
  const go = (to: number) => {
    const items = screen.items;
    if (to < 0 || to >= items.length || items[to]!.id === current) return;
    current = items[to]!.id;
    notice = null;
    screen.show(current);
    draw();
  };

  const draw = () => {
    const items = screen.items;
    if (!items.length) return;
    if (!items.some((i) => i.id === current)) current = items[Math.min(items.length - 1, index())]!.id;
    const at = index();
    const pad = input.pad;
    win.replaceChildren();
    win.classList.toggle('single', items.length === 1);
    win.classList.toggle('pad', pad);
    const x = h('button', { type: 'button', className: 'x', 'aria-label': t('ann.close'), html: pad ? '<span class="glyph">B</span>' : ICON.close, onclick: close });
    const viewport = h('div', { className: 'viewport' });
    const track = h('div', { className: 'track', style: `transform:translateX(${-at * 100}%)` });
    items.forEach((item, i) => {
      const pic = picture(item, pictures.of(item));
      const page = h('article', { className: pic ? 'page' : 'page nopic', 'aria-roledescription': 'slide', 'aria-label': t('ann.page', { n: String(i + 1), total: String(items.length) }), inert: i !== at, 'aria-hidden': i !== at ? 'true' : null });
      page.append(...[pic, h('div', { className: 'text' }, h('h2', { text: item.title }), h('p', { className: 'body', text: item.body }))].filter(Boolean) as Node[]);
      const button = screen.button(item.id) ?? (screen.uncertain(item.id) ? item.button : null);
      if (button) {
        const off = screen.uncertain(item.id);
        const isBusy = busy === item.id;
        const b = h('button', { type: 'button', className: isBusy ? 'primary busy' : 'primary', disabled: off, 'aria-busy': isBusy ? 'true' : null, onclick: () => void press() }, ...buttonBody(button.label, button.kind, pad, isBusy));
        page.append(h('div', { className: 'act' }, b, off ? h('p', { className: 'hint', text: t('ann.stale') }) : null));
      }
      track.append(page);
    });
    viewport.append(track);
    win.append(x, viewport);
    if (notice) win.append(h('div', { className: 'notice', role: 'status', html: ICON.gone }, notice));
    if (items.length > 1) {
      const prev = h('button', { type: 'button', className: 'arrow', 'aria-label': t('ann.previous'), html: pad ? '<span class="glyph">LB</span>' : ICON.prev, 'aria-hidden': at === 0 ? 'true' : null, tabindex: at === 0 ? '-1' : null, onclick: () => go(index() - 1) });
      const next = h('button', { type: 'button', className: 'arrow', 'aria-label': t('ann.next'), html: pad ? '<span class="glyph">RB</span>' : ICON.next, 'aria-hidden': at === items.length - 1 ? 'true' : null, tabindex: at === items.length - 1 ? '-1' : null, onclick: () => go(index() + 1) });
      win.append(h('div', { className: 'nav' }, prev, h('div', { className: 'dots', 'aria-hidden': 'true' }, ...items.map((_, i) => h('span', { className: i === at ? 'dot on' : 'dot' }))), next));
      swipe(viewport, track);
    }
    fit(win, viewport);
  };
  redraw = draw;

  const swipe = (viewport: El, track: El) => {
    let start: { x: number; at: number } | null = null;
    viewport.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse') return;
      start = { x: e.clientX, at: performance.now() };
      track.classList.add('drag');
      viewport.setPointerCapture(e.pointerId);
    });
    viewport.addEventListener('pointermove', (e) => {
      if (!start) return;
      track.style.transform = `translateX(calc(${-index() * 100}% + ${e.clientX - start.x}px))`;
    });
    const end = (e: PointerEvent) => {
      if (!start) return;
      const dx = e.clientX - start.x;
      const fast = Math.abs(dx) / (performance.now() - start.at) > 0.5;
      track.classList.remove('drag');
      start = null;
      if (dx < -60 || (fast && dx < -20)) go(index() + 1);
      else if (dx > 60 || (fast && dx > 20)) go(index() - 1);
      else track.style.transform = `translateX(${-index() * 100}%)`;
    };
    viewport.addEventListener('pointerup', end);
    viewport.addEventListener('pointercancel', end);
  };

  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'ArrowRight') {
      go(index() + 1);
      e.preventDefault();
    } else if (e.key === 'ArrowLeft') {
      go(index() - 1);
      e.preventDefault();
    } else if (e.key === 'Escape') close();
    else if (e.key === 'Enter') {
      const active = root.activeElement as El | null;
      if (active && active.tagName === 'BUTTON') return;
      void press();
    } else if (e.key === 'Tab') trap(e, root, win);
  };
  window.addEventListener('keydown', onKey);
  const input = new Input(() => draw(), { a: () => void press(), b: close, left: () => go(index() - 1), right: () => go(index() + 1) });
  const stopChange = screen.onChange(() => {
    if (!screen.isOpen) return;
    if (!screen.items.length) return close();
    draw();
  });
  draw();
  // The first page is on the screen now: only now is it seen.
  screen.show(current);
  win.focus({ preventScroll: true });
  return done;
}

/**
 * The "Announcements" section on an open screen: the list (newest first, unread marked), one announcement read
 * in full, an offline copy marked as possibly out of date with its buttons off. Resolves with the action of a
 * pressed button, or null when the player closed it.
 */
export function announcementInbox(d: AnnouncementDrawing, screen: AnnouncementScreen, options: { stale: boolean }): Promise<AnnouncementAction | null> {
  const t = (key: UiTextKey, vars?: Record<string, string>) => textFor(d.texts, key, vars);
  let redraw: () => void = () => undefined;
  const pictures = new Pictures(() => redraw());
  const { root, remove } = d.layer();
  const box = h('section', { className: 'box', role: 'dialog', 'aria-modal': 'true', 'aria-label': t('ann.title'), tabindex: '-1' });
  root.append(h('div', { className: 'kw backdrop' }, box));
  const read = new Set(screen.items.filter((i) => (i as InboxAnnouncement).read).map((i) => i.id));
  const day = new Intl.DateTimeFormat(d.locale, { month: 'short', day: 'numeric' });
  let open: string | null = null;
  let lastRow: string | null = null;
  let focusedView: string | null | undefined;
  let busy: string | null = null;
  let settle: (a: AnnouncementAction | null) => void = () => undefined;
  const done = new Promise<AnnouncementAction | null>((resolve) => (settle = resolve));

  const finish = (action: AnnouncementAction | null) => {
    stopChange();
    input.stop();
    window.removeEventListener('keydown', onKey);
    remove();
    settle(action);
  };
  const close = () => {
    screen.close();
    finish(null);
  };
  const back = () => {
    lastRow = open;
    open = null;
    screen.show(null);
    draw();
  };
  const openItem = (id: string) => {
    open = id;
    read.add(id);
    screen.show(id);
    draw();
  };
  const press = async (id: string) => {
    if (busy || !screen.button(id)) return;
    busy = id;
    draw();
    const action = await screen.press(id);
    busy = null;
    if (action) {
      openTarget(action);
      return finish(action);
    }
    if (!screen.isOpen) return finish(null);
    if (!screen.items.some((i) => i.id === id)) {
      open = null;
      d.notice(t('ann.gone'));
    }
    draw();
  };

  const draw = () => {
    const pad = input.pad;
    box.replaceChildren();
    const x = h('button', { type: 'button', className: 'ib', 'aria-label': t('ann.close'), html: pad ? '<span class="glyph">B</span>' : ICON.close, onclick: close });
    const stale = options.stale && screen.stale ? h('div', { className: 'stale', role: 'status', html: ICON.offline }, t('ann.stale')) : null;
    const item = open ? screen.items.find((i) => i.id === open) : undefined;
    if (!item) {
      open = null;
      box.append(h('header', { className: 'head' }, h('h1', { text: t('ann.title') }), x));
      if (stale) box.append(stale);
      box.classList.toggle('bare', screen.items.length === 0);
      if (!screen.items.length) {
        box.append(h('div', { className: 'empty', text: t('ann.empty') }));
        return;
      }
      const list = h('ul', { className: 'list' });
      for (const it of screen.items) {
        const unread = !read.has(it.id);
        const thumb = it.image ? h('span', { className: 'thumb' }, h('img', { src: it.image.url, alt: '' })) : h('span', { className: 'thumb', html: ICON.megaphone });
        const row = h('button', { type: 'button', className: unread ? 'row unread' : 'row', 'data-id': it.id, onclick: () => openItem(it.id) }, thumb, h('span', { className: 'tt' }, h('b', { text: it.title }), h('small', { text: day.format(new Date(it.startsAt)) })), h('span', { className: 'udot', 'aria-label': unread ? t('ann.unread') : null }));
        list.append(h('li', {}, row));
      }
      box.append(list);
      if (focusedView !== null) {
        focusedView = null;
        const again = lastRow ? box.querySelector<El>(`.row[data-id="${CSS.escape(lastRow)}"]`) : null;
        (again ?? box).focus({ preventScroll: true });
      }
      return;
    }
    box.classList.remove('bare');
    const backButton = h('button', { type: 'button', className: 'ib', 'aria-label': t('ann.back'), html: ICON.back, onclick: back });
    box.append(h('header', { className: 'head sub' }, backButton, h('h1', { text: t('ann.title') }), x));
    if (stale) box.append(stale);
    const body = h('div', { className: 'read' });
    const pic = picture(item, pictures.of(item));
    if (pic) body.append(pic);
    body.append(h('h2', { text: item.title }), h('time', { datetime: item.startsAt, text: day.format(new Date(item.startsAt)) }), h('p', { className: 'body', text: item.body }));
    box.append(body);
    const button = screen.button(item.id) ?? (screen.uncertain(item.id) ? item.button : null);
    let primary: El | null = null;
    if (button) {
      const off = screen.uncertain(item.id);
      const isBusy = busy === item.id;
      primary = h('button', { type: 'button', className: isBusy ? 'primary busy' : 'primary', disabled: off, 'aria-busy': isBusy ? 'true' : null, onclick: () => void press(item.id) }, ...buttonBody(button.label, button.kind, pad, isBusy));
      box.append(h('div', { className: 'foot' }, primary, off ? h('p', { className: 'hint', text: t('ann.stale') }) : null));
    }
    if (focusedView !== item.id) {
      focusedView = item.id;
      ((primary && !(primary as HTMLButtonElement).disabled ? primary : backButton) as El).focus();
    }
  };
  redraw = draw;

  const moveRow = (step: number) => {
    const rows = Array.from(box.querySelectorAll<El>('.row'));
    if (!rows.length) return;
    const i = rows.indexOf(root.activeElement as El);
    rows[Math.max(0, Math.min(rows.length - 1, i < 0 ? 0 : i + step))]!.focus();
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      if (open) back();
      else close();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      moveRow(e.key === 'ArrowDown' ? 1 : -1);
      e.preventDefault();
    } else if (e.key === 'Tab') trap(e, root, box);
  };
  window.addEventListener('keydown', onKey);
  const input = new Input(() => draw(), { a: () => (root.activeElement?.tagName === 'BUTTON' ? (root.activeElement as HTMLButtonElement).click() : moveRow(0)), b: () => (open ? back() : close()), up: () => moveRow(-1), down: () => moveRow(1) });
  const stopChange = screen.onChange(() => {
    if (screen.isOpen) draw();
  });
  draw();
  return done;
}
