import type { Player } from '../identity.js';
import { ACCOUNT_URL, type KrtuworksUi, type SaveCard, type UiAnswer, type UiDialog, type UiHost, type UiMemory, type UiScreen } from './core.js';
import { daysInMonth } from './format.js';
import { textFor, textSegments, type UiTextKey, type UiTexts } from './texts.js';
import { THEME_CSS, UNIT_CSS, c, dress, u, type UiTheme } from './units.js';
import { ANNOUNCEMENT_CSS, announcementInbox, announcementWindow } from './announcementsDom.js';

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

type Make = <K extends keyof HTMLElementTagNameMap>(tag: K, props?: Partial<HTMLElementTagNameMap[K]> & { className?: string }, ...children: Array<Node | string | null>) => HTMLElementTagNameMap[K];

const el: Make = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  for (const child of children) if (child !== null) node.append(child);
  return node;
};

/** A shadow root on `document.body` holding one screen at a time, styled by `UI_CSS`. */
function layer(options: { scale?: number; theme?: UiTheme }): { root: ShadowRoot; remove(): void } {
  const host = document.createElement('krtuworks-layer');
  dress(host, options);
  const root = host.attachShadow({ mode: 'open' });
  root.append(el('style', { textContent: UI_CSS }));
  document.body.append(host);
  return { root, remove: () => host.remove() };
}

function sentence(texts: UiTexts, key: UiTextKey, links: Record<string, { href: string; text: string }>): Node[] {
  return textSegments(texts, key).map((part) =>
    typeof part === 'string' ? document.createTextNode(part) : links[part.mark] ? el('a', { href: links[part.mark].href, target: '_blank', rel: 'noopener', textContent: links[part.mark].text }) : document.createTextNode(`{${part.mark}}`),
  );
}

function saveCard(card: SaveCard, texts: UiTexts): HTMLButtonElement {
  const name = el('div', { className: 'save-name', textContent: card.label }, card.newer ? el('span', { className: 'tag', textContent: textFor(texts, 'conflict.newer') }) : null);
  const lines = [...(card.summary?.title ? [card.summary.title] : []), ...(card.summary?.lines ?? []), card.when, card.size].filter(Boolean);
  const meta = el('div', { className: 'meta' });
  lines.forEach((line, i) => meta.append(...(i ? [el('br'), line] : [line])));
  return el('button', { className: 'save', type: 'button' }, card.summary?.image ? el('img', { src: card.summary.image, alt: '' }) : null, name, meta);
}

function draw(screen: UiScreen, texts: UiTexts, answer: (a: UiAnswer) => void): HTMLElement {
  const t = (key: UiTextKey, vars?: Record<string, string>) => textFor(texts, key, vars);
  const legal = (termsUrl: string, privacyUrl: string) => ({ terms: { href: termsUrl, text: t('age.termsLink') }, privacy: { href: privacyUrl, text: t('age.privacyLink') } });
  const card = (wide = false) => el('div', { className: wide ? 'card wide' : 'card' });
  switch (screen.kind) {
    case 'age': {
      const box = card();
      const day = el('select', { name: 'day' }, el('option', { value: '', textContent: '' }));
      for (let d = 1; d <= 31; d += 1) day.append(el('option', { value: String(d), textContent: String(d) }));
      const month = el('select', { name: 'month' }, el('option', { value: '', textContent: '' }));
      for (let m = 1; m <= 12; m += 1) month.append(el('option', { value: String(m), textContent: t(`month.${m}` as UiTextKey) }));
      const year = el('select', { name: 'year' }, el('option', { value: '', textContent: '' }));
      for (const y of screen.years) year.append(el('option', { value: String(y), textContent: String(y) }));
      const trimDays = () => {
        const max = year.value && month.value ? daysInMonth(Number(year.value), Number(month.value)) : 31;
        for (const option of Array.from(day.options)) option.disabled = Number(option.value) > max;
        if (Number(day.value) > max) day.value = '';
      };
      year.addEventListener('change', trimDays);
      month.addEventListener('change', trimDays);
      const field = (key: UiTextKey, select: HTMLSelectElement) => el('label', {}, el('span', { className: 'field-name', textContent: t(key) }), select);
      const fields = { d: field('age.day', day), m: field('age.month', month), y: field('age.year', year) };
      const row = el('div', { className: 'row' }, ...screen.order.split('').map((k) => fields[k as 'd' | 'm' | 'y']));
      const accept = el('input', { type: 'checkbox' });
      const check = el('label', { className: 'check' }, accept, el('span', {}, ...sentence(texts, 'age.accept', legal(screen.termsUrl, screen.privacyUrl))));
      const problem = screen.problem ? el('div', { className: 'problem', role: 'alert', textContent: t(screen.problem === 'invalid' ? 'age.invalid' : 'age.acceptNeeded') }) : null;
      const go = el('button', { type: 'button', textContent: t('age.continue') });
      go.addEventListener('click', () => answer({ kind: 'birth', year: Number(year.value), month: Number(month.value), day: Number(day.value), accepted: accept.checked }));
      const actions = el('div', { className: 'stack' }, go);
      if (screen.signIn) {
        const signIn = el('button', { type: 'button', className: 'ghost', textContent: t('age.signIn') });
        signIn.addEventListener('click', () => answer({ kind: 'signIn' }));
        actions.append(signIn);
      }
      box.append(el('h2', { textContent: t('age.title') }), problem ?? '', row, check, actions);
      return box;
    }
    case 'terms': {
      const go = el('button', { type: 'button', textContent: t('terms.accept') });
      go.addEventListener('click', () => answer({ kind: 'accept' }));
      const box = card();
      box.append(el('h2', { textContent: t('terms.title') }), el('p', {}, ...sentence(texts, 'terms.body', legal(screen.termsUrl, screen.privacyUrl))), go);
      return box;
    }
    case 'underage': {
      const go = el('button', { type: 'button', textContent: t('underage.play') });
      go.addEventListener('click', () => answer({ kind: 'offline' }));
      const box = card();
      box.append(el('h2', { textContent: t('underage.title') }), el('p', { textContent: t('underage.body') }), go);
      return box;
    }
    case 'conflict': {
      let picked: 0 | 1 = screen.cards[0].newer ? 0 : 1;
      const cards = screen.cards.map((c) => saveCard(c, texts));
      const mark = () => cards.forEach((c, i) => c.setAttribute('aria-pressed', String(i === picked)));
      cards.forEach((c, i) =>
        c.addEventListener('click', () => {
          picked = i as 0 | 1;
          mark();
        }),
      );
      mark();
      const keep = el('button', { type: 'button', textContent: t('conflict.keep') });
      keep.addEventListener('click', () => answer({ kind: 'keep', card: picked }));
      const box = card(true);
      box.append(el('h2', { textContent: t('conflict.title', { slot: screen.slot }) }), el('p', { textContent: t('conflict.body') }), el('div', { className: 'saves' }, ...cards), keep);
      return box;
    }
    case 'error': {
      const actions = el('div', { className: 'stack' });
      if (screen.retry) {
        const retry = el('button', { type: 'button', textContent: t('error.retry') });
        retry.addEventListener('click', () => answer({ kind: 'retry' }));
        actions.append(retry);
      }
      const keepPlaying = el('button', { type: 'button', className: screen.retry ? 'ghost' : '', textContent: t('error.continue') });
      keepPlaying.addEventListener('click', () => answer({ kind: 'continue' }));
      actions.append(keepPlaying);
      const box = card();
      box.append(el('h2', { textContent: t('error.title') }), el('div', { className: 'problem', role: 'alert', textContent: screen.message }), actions);
      return box;
    }
    case 'crash': {
      const text = el('textarea', { maxLength: 4000, placeholder: t('crash.placeholder'), value: screen.text });
      text.setAttribute('aria-label', t('crash.title'));
      const cancel = el('button', { type: 'button', className: 'ghost', textContent: t('crash.cancel') });
      const send = el('button', { type: 'button', textContent: t('crash.send'), disabled: !screen.text.trim() });
      text.addEventListener('input', () => (send.disabled = !text.value.trim()));
      cancel.addEventListener('click', () => answer({ kind: 'continue' }));
      send.addEventListener('click', () => answer({ kind: 'send', text: text.value }));
      const problem = screen.problem ? el('div', { className: 'problem', role: 'alert', textContent: screen.problem }) : null;
      const box = card();
      box.append(el('h2', { textContent: t('crash.title') }), problem ?? '', text, el('p', { className: 'note', textContent: t('crash.note') }), el('div', { className: 'row' }, cancel, send));
      return box;
    }
  }
}

/** The page's elements for the screens: one modal at a time, focus inside it while it is open. */
export function domHost(options: { texts?: UiTexts; scale?: number; theme?: UiTheme; locale?: string } = {}): UiHost {
  const texts = options.texts ?? {};
  const drawing = { layer: () => layer(options), texts, locale: options.locale, notice: (text: string) => host.notice?.(text) };
  const host: UiHost = {
    announcements: (screen) => announcementWindow(drawing, screen),
    announcementInbox: (screen, opened) => announcementInbox(drawing, screen, opened),
    show(screen: UiScreen): UiDialog {
      const { root, remove } = layer(options);
      const before = document.activeElement as HTMLElement | null;
      let settle: (a: UiAnswer) => void = () => undefined;
      const answer = new Promise<UiAnswer>((resolve) => (settle = resolve));
      const box = draw(screen, texts, (a) => settle(a));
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
    },
    remind() {
      const { root, remove } = layer(options);
      const t = (key: UiTextKey) => textFor(texts, key);
      let settle: (a: 'link' | 'later') => void = () => undefined;
      const answer = new Promise<'link' | 'later'>((resolve) => (settle = resolve));
      const later = el('button', { type: 'button', className: 'ghost', textContent: t('reminder.later') });
      const link = el('button', { type: 'button', textContent: t('reminder.link') });
      later.addEventListener('click', () => settle('later'));
      link.addEventListener('click', () => settle('link'));
      const timer = setTimeout(() => settle('later'), 20_000);
      root.append(el('div', { className: 'kw toast', role: 'status' }, el('p', {}, el('strong', { textContent: t('reminder.title') }), t('reminder.body')), el('div', { className: 'actions' }, later, link)));
      void answer.then(() => {
        clearTimeout(timer);
        remove();
      });
      return { answer, close: () => settle('later') };
    },
    askCrash() {
      const { root, remove } = layer(options);
      const t = (key: UiTextKey) => textFor(texts, key);
      let settle: (a: 'tell' | 'later') => void = () => undefined;
      const answer = new Promise<'tell' | 'later'>((resolve) => (settle = resolve));
      const later = el('button', { type: 'button', className: 'ghost', textContent: t('crashPrompt.later') });
      const tell = el('button', { type: 'button', textContent: t('crashPrompt.tell') });
      later.addEventListener('click', () => settle('later'));
      tell.addEventListener('click', () => settle('tell'));
      const timer = setTimeout(() => settle('later'), 20_000);
      root.append(el('div', { className: 'kw toast', role: 'status' }, el('p', {}, el('strong', { textContent: t('crashPrompt.title') }), t('crashPrompt.body')), el('div', { className: 'actions' }, later, tell)));
      void answer.then(() => {
        clearTimeout(timer);
        remove();
      });
      return { answer, close: () => settle('later') };
    },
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
