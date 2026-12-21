import type { AnnouncementAction, AnnouncementItem, AnnouncementScreen } from '../../announcements.js';
import type { UiTexts } from '../texts.js';

const svg = (cls: string, body: string) => `<svg class="${cls}" viewBox="0 0 24 24" aria-hidden="true">${body}</svg>`;
export const ICON = {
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

export type El = HTMLElement;
export function h(tag: string, props: Record<string, unknown> = {}, ...kids: Array<Node | string | null | false | undefined>): El {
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

export type PictureState = 'ready' | 'loading' | 'failed';

/** Pictures by announcement: the first page waits up to 3 seconds, the rest load behind and redraw when ready. */
export class Pictures {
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

export function picture(item: AnnouncementItem, state: PictureState | null): El | null {
  if (!item.image || state === null || state === 'failed') return null;
  const ratio = `${item.image.width} / ${item.image.height}`;
  if (state === 'loading') return h('figure', { className: 'pic loading', style: `aspect-ratio:${ratio}` });
  return h('figure', { className: 'pic', style: `aspect-ratio:${ratio}` }, h('img', { src: item.image.url, alt: '' }));
}

/** What a screen shows, as text: two reads that are equal need no redraw (only what is drawn counts: the check ticket and the dates change with reads and are not drawn). */
export function screenSignature(screen: AnnouncementScreen): string {
  return JSON.stringify([screen.stale, screen.items.map((item) => [item.id, item.title, item.body, item.image, item.button, screen.button(item.id), screen.uncertain(item.id)])]);
}

/** Controller input since the last mouse, touch or key decides whether the buttons show controller glyphs. */
export class Input {
  pad = false;
  private frame = 0;
  private was: Record<string, boolean> = {};
  constructor(
    private readonly onMode: () => void,
    private readonly handlers: Partial<Record<'a' | 'b' | 'left' | 'right' | 'up' | 'down', () => void>>,
  ) {
    window.addEventListener('keydown', this.leave, true);
    window.addEventListener('pointerdown', this.leave, true);
    // The first look comes with the next frame: the owner of the input is not finished yet while its constructor runs.
    this.frame = requestAnimationFrame(this.poll);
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

export function trap(event: KeyboardEvent, root: ShadowRoot, scope: El): void {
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

export function openTarget(action: AnnouncementAction): void {
  if (action.kind === 'url' && /^https:\/\//.test(action.target)) window.open(action.target, '_blank', 'noopener');
}

export function buttonBody(label: string, kind: 'url' | 'deeplink', pad: boolean, busy: boolean): Array<Node> {
  const out: Node[] = [];
  if (pad) out.push(h('span', { className: 'glyph', text: 'A' }));
  out.push(h('span', { className: 'lbl', text: label }));
  if (kind === 'url') out.push(h('span', { html: ICON.out, style: 'display:grid' }));
  if (busy) out.push(h('span', { className: 'spin', 'aria-hidden': 'true' }));
  return out;
}

/** The window takes the height of the page on show, up to the screen; a longer text scrolls inside its page. */
export function fit(win: El, viewport: El): void {
  const page = viewport.querySelector<El>('.page:not([inert])');
  if (!page) return;
  const natural = Array.from(page.children).reduce((sum, child) => sum + (child.classList.contains('text') ? child.scrollHeight : (child as El).offsetHeight), 0);
  const others = Array.from(win.children).filter((child) => child !== viewport && getComputedStyle(child).position !== 'absolute').reduce((sum, child) => sum + (child as El).offsetHeight, 2);
  const gutter = 2 * parseFloat(getComputedStyle(win.parentElement!).paddingTop);
  viewport.style.height = `${Math.min(natural, window.innerHeight - gutter - others)}px`;
  for (const text of Array.from(viewport.querySelectorAll<El>('.text'))) text.classList.toggle('scrolls', text.scrollHeight > text.clientHeight + 1);
}

