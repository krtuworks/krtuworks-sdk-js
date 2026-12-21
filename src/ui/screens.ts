import type { SaveCard, UiAnswer, UiScreen } from './core.js';
import { el } from './elements.js';
import { daysInMonth } from './format.js';
import { textFor, textSegments, type UiTextKey, type UiTexts } from './texts.js';

/** What a screen's builder is given: the texts, the answer to call, the card to put the screen in. */
interface ScreenContext {
  texts: UiTexts;
  t: (key: UiTextKey, vars?: Record<string, string>) => string;
  answer: (a: UiAnswer) => void;
  card: (wide?: boolean) => HTMLElement;
}

type ScreenOf<K extends UiScreen['kind']> = Extract<UiScreen, { kind: K }>;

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

const legal = (ctx: ScreenContext, termsUrl: string, privacyUrl: string) => ({ terms: { href: termsUrl, text: ctx.t('age.termsLink') }, privacy: { href: privacyUrl, text: ctx.t('age.privacyLink') } });

/** A select of the options `[value, label]`, with a blank first. */
function select(name: string, options: Array<[string, string]>): HTMLSelectElement {
  const box = el('select', { name }, el('option', { value: '', textContent: '' }));
  for (const [value, label] of options) box.append(el('option', { value, textContent: label }));
  return box;
}

function ageScreen(screen: ScreenOf<'age'>, ctx: ScreenContext): HTMLElement {
  const { t } = ctx;
  const day = select('day', Array.from({ length: 31 }, (_, i) => [String(i + 1), String(i + 1)]));
  const month = select('month', Array.from({ length: 12 }, (_, i) => [String(i + 1), t(`month.${i + 1}` as UiTextKey)]));
  const year = select('year', screen.years.map((y) => [String(y), String(y)]));
  const trimDays = () => {
    const max = year.value && month.value ? daysInMonth(Number(year.value), Number(month.value)) : 31;
    for (const option of Array.from(day.options)) option.disabled = Number(option.value) > max;
    if (Number(day.value) > max) day.value = '';
  };
  year.addEventListener('change', trimDays);
  month.addEventListener('change', trimDays);
  const field = (key: UiTextKey, box: HTMLSelectElement) => el('label', {}, el('span', { className: 'field-name', textContent: t(key) }), box);
  const fields = { d: field('age.day', day), m: field('age.month', month), y: field('age.year', year) };
  const row = el('div', { className: 'row' }, ...screen.order.split('').map((k) => fields[k as 'd' | 'm' | 'y']));
  const accept = el('input', { type: 'checkbox' });
  const check = el('label', { className: 'check' }, accept, el('span', {}, ...sentence(ctx.texts, 'age.accept', legal(ctx, screen.termsUrl, screen.privacyUrl))));
  const problem = screen.problem ? el('div', { className: 'problem', role: 'alert', textContent: t(screen.problem === 'invalid' ? 'age.invalid' : 'age.acceptNeeded') }) : null;
  const go = el('button', { type: 'button', textContent: t('age.continue') });
  go.addEventListener('click', () => ctx.answer({ kind: 'birth', year: Number(year.value), month: Number(month.value), day: Number(day.value), accepted: accept.checked }));
  const actions = el('div', { className: 'stack' }, go);
  if (screen.signIn) {
    const signIn = el('button', { type: 'button', className: 'ghost', textContent: t('age.signIn') });
    signIn.addEventListener('click', () => ctx.answer({ kind: 'signIn' }));
    actions.append(signIn);
  }
  const box = ctx.card();
  box.append(el('h2', { textContent: t('age.title') }), problem ?? '', row, check, actions);
  return box;
}

function termsScreen(screen: ScreenOf<'terms'>, ctx: ScreenContext): HTMLElement {
  const go = el('button', { type: 'button', textContent: ctx.t('terms.accept') });
  go.addEventListener('click', () => ctx.answer({ kind: 'accept' }));
  const box = ctx.card();
  box.append(el('h2', { textContent: ctx.t('terms.title') }), el('p', {}, ...sentence(ctx.texts, 'terms.body', legal(ctx, screen.termsUrl, screen.privacyUrl))), go);
  return box;
}

function underageScreen(_screen: ScreenOf<'underage'>, ctx: ScreenContext): HTMLElement {
  const go = el('button', { type: 'button', textContent: ctx.t('underage.play') });
  go.addEventListener('click', () => ctx.answer({ kind: 'offline' }));
  const box = ctx.card();
  box.append(el('h2', { textContent: ctx.t('underage.title') }), el('p', { textContent: ctx.t('underage.body') }), go);
  return box;
}

function conflictScreen(screen: ScreenOf<'conflict'>, ctx: ScreenContext): HTMLElement {
  let picked: 0 | 1 = screen.cards[0].newer ? 0 : 1;
  const cards = screen.cards.map((c) => saveCard(c, ctx.texts));
  const mark = () => cards.forEach((c, i) => c.setAttribute('aria-pressed', String(i === picked)));
  cards.forEach((c, i) =>
    c.addEventListener('click', () => {
      picked = i as 0 | 1;
      mark();
    }),
  );
  mark();
  const keep = el('button', { type: 'button', textContent: ctx.t('conflict.keep') });
  keep.addEventListener('click', () => ctx.answer({ kind: 'keep', card: picked }));
  const box = ctx.card(true);
  box.append(el('h2', { textContent: ctx.t('conflict.title', { slot: screen.slot }) }), el('p', { textContent: ctx.t('conflict.body') }), el('div', { className: 'saves' }, ...cards), keep);
  return box;
}

function errorScreen(screen: ScreenOf<'error'>, ctx: ScreenContext): HTMLElement {
  const actions = el('div', { className: 'stack' });
  if (screen.retry) {
    const retry = el('button', { type: 'button', textContent: ctx.t('error.retry') });
    retry.addEventListener('click', () => ctx.answer({ kind: 'retry' }));
    actions.append(retry);
  }
  if (screen.signIn) {
    const signIn = el('button', { type: 'button', className: 'ghost', textContent: ctx.t('age.signIn') });
    signIn.addEventListener('click', () => ctx.answer({ kind: 'signIn' }));
    actions.append(signIn);
  }
  if (screen.startOver) {
    const startOver = el('button', { type: 'button', className: 'ghost', textContent: ctx.t('error.startOver') });
    startOver.addEventListener('click', () => ctx.answer({ kind: 'startOver' }));
    actions.append(startOver);
  }
  const keepPlaying = el('button', { type: 'button', className: screen.retry ? 'ghost' : '', textContent: ctx.t('error.continue') });
  keepPlaying.addEventListener('click', () => ctx.answer({ kind: 'continue' }));
  actions.append(keepPlaying);
  const box = ctx.card();
  box.append(el('h2', { textContent: ctx.t('error.title') }), el('div', { className: 'problem', role: 'alert', textContent: screen.message }), actions);
  return box;
}

function crashScreen(screen: ScreenOf<'crash'>, ctx: ScreenContext): HTMLElement {
  const { t } = ctx;
  const text = el('textarea', { maxLength: 4000, placeholder: t('crash.placeholder'), value: screen.text });
  text.setAttribute('aria-label', t('crash.title'));
  const cancel = el('button', { type: 'button', className: 'ghost', textContent: t('crash.cancel') });
  const send = el('button', { type: 'button', textContent: t('crash.send'), disabled: !screen.text.trim() });
  text.addEventListener('input', () => (send.disabled = !text.value.trim()));
  cancel.addEventListener('click', () => ctx.answer({ kind: 'continue' }));
  send.addEventListener('click', () => ctx.answer({ kind: 'send', text: text.value }));
  const problem = screen.problem ? el('div', { className: 'problem', role: 'alert', textContent: screen.problem }) : null;
  const box = ctx.card();
  box.append(el('h2', { textContent: t('crash.title') }), problem ?? '', text, el('p', { className: 'note', textContent: t('crash.note') }), el('div', { className: 'row' }, cancel, send));
  return box;
}

/** One builder per screen kind: a new kind in `UiScreen` does not compile until it has its builder here. */
const SCREENS: { [K in UiScreen['kind']]: (screen: ScreenOf<K>, ctx: ScreenContext) => HTMLElement } = {
  age: ageScreen,
  terms: termsScreen,
  underage: underageScreen,
  conflict: conflictScreen,
  error: errorScreen,
  crash: crashScreen,
};

/** The page elements of one screen; `answer` is called with what the player did. */
export function drawScreen(screen: UiScreen, texts: UiTexts, answer: (a: UiAnswer) => void): HTMLElement {
  const ctx: ScreenContext = {
    texts,
    t: (key, vars) => textFor(texts, key, vars),
    answer,
    card: (wide = false) => el('div', { className: wide ? 'card wide' : 'card' }),
  };
  return (SCREENS[screen.kind] as (s: UiScreen, c: ScreenContext) => HTMLElement)(screen, ctx);
}
