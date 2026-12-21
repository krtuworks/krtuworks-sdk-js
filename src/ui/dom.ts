import type { Player } from '../identity.js';
import { ACCOUNT_URL, type KrtuworksUi, type UiAnswer, type UiDialog, type UiHost, type UiMemory, type UiScreen } from './core.js';
import { el } from './elements.js';
import { drawScreen } from './screens.js';
import { textFor, type UiTextKey, type UiTexts } from './texts.js';
import { THEME_CSS, UNIT_CSS, c, dress, u, type UiTheme } from './units.js';
import { ANNOUNCEMENT_CSS } from './announcements/css.js';
import { announcementInbox } from './announcements/inbox.js';
import { announcementWindow } from './announcements/window.js';

export { DECK_MIN_TEXT_PX, UI_MIN_UNIT_PX, UI_UNIT_PX, scaleUnit, type UiTheme } from './units.js';

/**
 * The screens as page elements. Every colour, corner and font is a CSS variable a page can set on
 * `:root` or on the elements: `--kw-surface`, `--kw-raised`, `--kw-line`, `--kw-text`, `--kw-muted`,
 * `--kw-accent`, `--kw-accent-ink`, `--kw-danger`, `--kw-radius`, `--kw-radius-sm`, `--kw-font`, `--kw-backdrop`.
 * Sizes follow one unit, `--kw-u`: 1px on phones; on a landscape screen it grows with the screen like a game's
 * interface (1.25px at 1280x800, the same proportions at 1920x1080 and 2560x1440), on a portrait one with its
 * width. The `scale` option sets it instead, never under the Steam Deck reading minimum. The `theme` option picks
 * the default colours: dark (the default), light, or the device's.
 */
export const UI_CSS = `
:host { all: initial; }
${UNIT_CSS}${THEME_CSS}.kw { font-family: var(--kw-font, -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif); color: ${c('text')}; font-size: ${u(15)}; line-height: 1.5; }
.backdrop { position: fixed; inset: 0; z-index: 2147483000; display: grid; place-items: center; padding: ${u(16)}; background: ${c('backdrop')}; }
.card { box-sizing: border-box; width: min(${u(420)}, 100%); max-height: calc(100vh - ${u(32)}); overflow: auto; background: ${c('surface')}; border: 1px solid ${c('line')}; border-radius: var(--kw-radius, ${u(16)}); padding: ${u(22)}; box-shadow: 0 ${u(20)} ${u(60)} rgba(0,0,0,.45); }
.card.wide { width: min(${u(560)}, 100%); }
h2 { font-size: ${u(19)}; font-weight: 650; margin: 0 0 ${u(6)}; letter-spacing: -.01em; }
p { margin: 0 0 ${u(16)}; color: ${c('muted')}; font-size: ${u(14)}; }
a { color: ${c('accent')}; font-weight: 600; text-decoration: none; }
a:hover { text-decoration: underline; }
.row { display: flex; gap: ${u(8)}; }
.row > label { flex: 1; min-width: 0; }
.field-name { display: block; font-size: ${u(14)}; color: ${c('muted')}; margin: 0 0 ${u(6)}; }
select { width: 100%; height: ${u(44)}; padding: 0 ${u(10)}; font: inherit; font-size: ${u(16)}; color: ${c('text')}; background: ${c('raised')}; border: 1px solid ${c('line')}; border-radius: var(--kw-radius-sm, ${u(10)}); }
.check { display: flex; gap: ${u(10)}; align-items: flex-start; margin: ${u(16)} 0 ${u(18)}; font-size: ${u(14)}; cursor: pointer; }
.check input { width: ${u(20)}; height: ${u(20)}; margin: 1px 0 0; accent-color: ${c('accent')}; flex: none; }
.stack { display: grid; gap: ${u(8)}; }
button { box-sizing: border-box; display: inline-flex; align-items: center; justify-content: center; gap: ${u(8)}; width: 100%; min-height: ${u(46)}; padding: 0 ${u(16)}; border: 0; border-radius: var(--kw-radius-sm, ${u(10)}); font: inherit; font-weight: 650; font-size: ${u(15)}; cursor: pointer; background: ${c('accent')}; color: ${c('accent-ink')}; }
button.ghost { background: transparent; color: ${c('text')}; border: 1px solid ${c('line')}; }
button:focus-visible, .save:focus-visible, select:focus-visible, a:focus-visible { outline: ${u(3)} solid ${c('focus')}; outline-offset: ${u(2)}; }
.problem { border-left: ${u(3)} solid ${c('danger')}; padding: ${u(2)} 0 ${u(2)} ${u(12)}; margin: 0 0 ${u(14)}; font-size: ${u(14)}; color: ${c('text')}; }
.saves { display: grid; grid-template-columns: 1fr 1fr; gap: ${u(10)}; margin: 0 0 ${u(14)}; }
@media (max-width: 480px) { .saves { grid-template-columns: 1fr; } }
.save { all: unset; box-sizing: border-box; display: grid; gap: ${u(8)}; align-content: start; padding: ${u(14)}; cursor: pointer; background: ${c('raised')}; border: 1px solid ${c('line')}; border-radius: var(--kw-radius-sm, ${u(10)}); }
.save[aria-pressed="true"] { border-color: ${c('accent')}; box-shadow: 0 0 0 ${u(2)} ${c('accent')}; }
.save img { width: 100%; aspect-ratio: 16 / 9; object-fit: cover; border-radius: ${u(6)}; }
.save-name { font-weight: 650; font-size: ${u(14)}; }
.meta { font-size: ${u(14)}; color: ${c('muted')}; line-height: 1.45; }
.tag { display: inline-block; margin-left: ${u(6)}; padding: 1px ${u(7)}; border-radius: ${u(999)}; font-size: ${u(14)}; font-weight: 700; background: ${c('accent')}; color: ${c('accent-ink')}; }
.toast { position: fixed; left: ${u(16)}; bottom: ${u(16)}; z-index: 2147483000; box-sizing: border-box; width: min(${u(460)}, calc(100vw - ${u(32)})); display: flex; gap: ${u(14)}; align-items: center; padding: ${u(14)} ${u(14)} ${u(14)} ${u(16)}; background: ${c('surface')}; border: 1px solid ${c('line')}; border-radius: var(--kw-radius, ${u(16)}); box-shadow: 0 ${u(16)} ${u(40)} rgba(0,0,0,.45); }
.toast p { flex: 1; margin: 0; font-size: ${u(14)}; }
.toast strong { display: block; color: ${c('text')}; font-size: ${u(14.5)}; margin-bottom: ${u(2)}; }
.toast .actions { display: flex; gap: ${u(6)}; flex: none; }
.toast button { width: auto; min-height: ${u(38)}; padding: 0 ${u(14)}; font-size: ${u(14)}; }
.toast.brief { width: auto; max-width: min(${u(300)}, calc(100vw - ${u(32)})); }
textarea { box-sizing: border-box; width: 100%; min-height: ${u(112)}; resize: vertical; padding: ${u(12)}; margin: 0 0 ${u(6)}; font: inherit; font-size: ${u(15)}; line-height: 1.45; color: ${c('text')}; background: ${c('raised')}; border: 1px solid ${c('line')}; border-radius: var(--kw-radius-sm, ${u(10)}); }
textarea::placeholder { color: ${c('muted')}; }
textarea:focus-visible { outline: ${u(3)} solid ${c('focus')}; outline-offset: ${u(2)}; }
.note { font-size: ${u(14)}; color: ${c('muted')}; margin: 0 0 ${u(16)}; }
.row > button { flex: 1; }
button:disabled { opacity: .45; cursor: default; }
.chip { all: unset; box-sizing: border-box; display: inline-flex; align-items: center; gap: ${u(10)}; padding: ${u(6)} ${u(14)} ${u(6)} ${u(6)}; cursor: pointer; border-radius: ${u(999)}; background: ${c('surface')}; border: 1px solid ${c('line')}; }
.avatar { width: ${u(32)}; height: ${u(32)}; border-radius: 50%; display: grid; place-items: center; overflow: hidden; background: ${c('raised')}; font-weight: 700; font-size: ${u(14)}; }
.avatar img { width: 100%; height: 100%; object-fit: cover; }
.who { display: grid; line-height: 1.2; }
.who b { font-size: ${u(14)}; }
.who small { color: ${c('muted')}; font-size: ${u(14)}; }
.menu { position: absolute; z-index: 2147483001; min-width: ${u(200)}; margin-top: ${u(6)}; padding: ${u(6)}; display: grid; background: ${c('surface')}; border: 1px solid ${c('line')}; border-radius: var(--kw-radius-sm, ${u(10)}); box-shadow: 0 ${u(12)} ${u(32)} rgba(0,0,0,.4); }
.menu button { justify-content: flex-start; min-height: ${u(40)}; background: transparent; color: ${c('text')}; font-weight: 500; }
.menu button:hover { background: ${c('raised')}; }
.wrap { position: relative; display: inline-block; }
.signin { width: auto; padding: 0 ${u(18)} 0 ${u(12)}; }
.mark { width: ${u(24)}; height: ${u(24)}; border-radius: ${u(6)}; display: grid; place-items: center; font-weight: 800; font-size: ${u(14)}; background: ${c('accent-ink')}; color: ${c('accent')}; }
${ANNOUNCEMENT_CSS}
`;

/** A shadow root on `document.body` holding one screen at a time, styled by `UI_CSS`. */
function layer(options: { scale?: number; theme?: UiTheme }): { root: ShadowRoot; remove(): void } {
  const host = document.createElement('krtuworks-layer');
  dress(host, options);
  const root = host.attachShadow({ mode: 'open' });
  root.append(el('style', { textContent: UI_CSS }));
  document.body.append(host);
  return { root, remove: () => host.remove() };
}

type LookOptions = { scale?: number; theme?: UiTheme };

/** The prompts that sit in a corner: a question with a "later" and one other button; it goes by itself as "later" after 20 seconds. */
function cornerPrompt<Yes extends string>(
  options: LookOptions,
  texts: UiTexts,
  keys: { title: UiTextKey; body: UiTextKey; later: UiTextKey; yes: UiTextKey },
  yes: Yes,
): { readonly answer: Promise<Yes | 'later'>; close(): void } {
  const { root, remove } = layer(options);
  const t = (key: UiTextKey) => textFor(texts, key);
  let settle: (a: Yes | 'later') => void = () => undefined;
  const answer = new Promise<Yes | 'later'>((resolve) => (settle = resolve));
  const later = el('button', { type: 'button', className: 'ghost', textContent: t(keys.later) });
  const accept = el('button', { type: 'button', textContent: t(keys.yes) });
  later.addEventListener('click', () => settle('later'));
  accept.addEventListener('click', () => settle(yes));
  const timer = setTimeout(() => settle('later'), 20_000);
  root.append(el('div', { className: 'kw toast', role: 'status' }, el('p', {}, el('strong', { textContent: t(keys.title) }), t(keys.body)), el('div', { className: 'actions' }, later, accept)));
  void answer.then(() => {
    clearTimeout(timer);
    remove();
  });
  return { answer, close: () => settle('later') };
}

/** A modal screen: focus goes inside it and stays there while it is open, and returns to the page when it closes. */
function showScreen(options: LookOptions, texts: UiTexts, screen: UiScreen): UiDialog {
  const { root, remove } = layer(options);
  const before = document.activeElement as HTMLElement | null;
  let settle: (a: UiAnswer) => void = () => undefined;
  const answer = new Promise<UiAnswer>((resolve) => (settle = resolve));
  const box = drawScreen(screen, texts, (a) => settle(a));
  box.setAttribute('role', 'dialog');
  box.setAttribute('aria-modal', 'true');
  const shell = el('div', { className: 'kw backdrop' }, box);
  shell.addEventListener('keydown', (event) => {
    if (event.key !== 'Tab') return;
    const focusable = Array.from(box.querySelectorAll<HTMLElement>('button:not(:disabled), select, input, textarea, a'));
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && root.activeElement === first) {
      event.preventDefault();
      last?.focus();
    } else if (!event.shiftKey && root.activeElement === last) {
      event.preventDefault();
      first?.focus();
    }
  });
  root.append(shell);
  box.querySelector<HTMLElement>('textarea, select, button')?.focus();
  return {
    answer,
    close() {
      remove();
      before?.focus?.();
    },
  };
}

/** The page's elements for the screens: one modal at a time, focus inside it while it is open. */
export function domHost(options: { texts?: UiTexts; scale?: number; theme?: UiTheme; locale?: string } = {}): UiHost {
  const texts = options.texts ?? {};
  const drawing = { layer: () => layer(options), texts, locale: options.locale, notice: (text: string) => host.notice?.(text) };
  const host: UiHost = {
    announcements: (screen) => announcementWindow(drawing, screen),
    announcementInbox: (screen, opened) => announcementInbox(drawing, screen, opened),
    show: (screen) => showScreen(options, texts, screen),
    remind: () => cornerPrompt(options, texts, { title: 'reminder.title', body: 'reminder.body', later: 'reminder.later', yes: 'reminder.link' }, 'link'),
    askCrash: () => cornerPrompt(options, texts, { title: 'crashPrompt.title', body: 'crashPrompt.body', later: 'crashPrompt.later', yes: 'crashPrompt.tell' }, 'tell'),
    notice(text: string) {
      const { root, remove } = layer(options);
      root.append(el('div', { className: 'kw toast brief', role: 'status' }, el('p', {}, el('strong', { textContent: text }))));
      setTimeout(remove, 4_000);
    },
  };
  return host;
}

/** Remembers the components' small values in the page's storage (nothing when the browser refuses it). */
export function pageMemory(): UiMemory {
  return {
    get(key) {
      try {
        return window.localStorage.getItem(key);
      } catch {
        return null;
      }
    },
    set(key, value) {
      try {
        if (value === null) window.localStorage.removeItem(key);
        else window.localStorage.setItem(key, value);
      } catch {
        // Storage refused: the value lasts for this page only.
      }
    },
  };
}

let defined: KrtuworksUi | null = null;
let elementLook: { scale?: number; theme?: UiTheme } = {};

/** `<krtuworks-sign-in>` and `<krtuworks-account>` for the page, bound to `ui`. */
export function defineElements(ui: KrtuworksUi, options: { scale?: number; theme?: UiTheme } = {}): void {
  defined = ui;
  elementLook = options;
  if (customElements.get('krtuworks-sign-in')) return;

  class SignInButton extends HTMLElement {
    connectedCallback(): void {
      if (this.shadowRoot) return;
      dress(this, elementLook);
      const root = this.attachShadow({ mode: 'open' });
      const button = el('button', { type: 'button', className: 'signin' }, el('span', { className: 'mark', textContent: 'K' }), defined ? defined.t('signIn.button') : '');
      button.addEventListener('click', () => void defined?.signIn());
      root.append(el('style', { textContent: UI_CSS }), el('div', { className: 'kw' }, button));
    }
  }

  class AccountChip extends HTMLElement {
    private stop: (() => void) | null = null;

    connectedCallback(): void {
      if (!this.shadowRoot) this.attachShadow({ mode: 'open' });
      dress(this, elementLook);
      this.render();
      this.stop = defined?.client.onIdentityChange(() => this.render()) ?? null;
    }

    disconnectedCallback(): void {
      this.stop?.();
      this.stop = null;
    }

    private render(): void {
      const ui = defined;
      const root = this.shadowRoot as ShadowRoot;
      root.replaceChildren(el('style', { textContent: UI_CSS }));
      if (!ui) return;
      const player: Player | null = ui.client.player;
      if (!player) return;
      const guest = player.kind === 'guest';
      const name = guest ? ui.t('account.guest') : (player.username ?? ui.t('account.label'));
      const avatar = el('span', { className: 'avatar' }, player.picture ? el('img', { src: player.picture, alt: '' }) : name.slice(0, 1).toUpperCase());
      const chip = el('button', { type: 'button', className: 'chip' }, avatar, el('span', { className: 'who' }, el('b', { textContent: name }), el('small', { textContent: ui.t('account.label') })));
      chip.setAttribute('aria-haspopup', 'menu');
      const wrap = el('div', { className: 'kw wrap' }, chip);
      const item = (key: UiTextKey, run: () => void) => {
        const button = el('button', { type: 'button', textContent: ui.t(key) });
        button.setAttribute('role', 'menuitem');
        button.addEventListener('click', () => {
          menu?.remove();
          menu = null;
          run();
        });
        return button;
      };
      let menu: HTMLElement | null = null;
      chip.addEventListener('click', () => {
        if (menu) {
          menu.remove();
          menu = null;
          return;
        }
        menu = el('div', { className: 'menu' }, guest ? item('account.link', () => void ui.signIn()) : item('account.manage', () => window.open(ACCOUNT_URL, '_blank', 'noopener')), guest ? null : item('account.signOut', () => void ui.signOut()));
        menu.setAttribute('role', 'menu');
        wrap.append(menu);
      });
      root.append(wrap);
    }
  }

  customElements.define('krtuworks-sign-in', SignInButton);
  customElements.define('krtuworks-account', AccountChip);
}
