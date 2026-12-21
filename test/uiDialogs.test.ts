import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { domHost } from '../src/ui/dom.js';
import type { SaveCard, UiScreen } from '../src/ui/core.js';
import { UI_TEXTS } from '../src/ui/texts.js';
import { FakeElement, installDom, makeEvent, type DomHandle } from './fakeDom.js';

type Dom = DomHandle & { layerRoot(): FakeElement };

function page(): Dom {
  const dom = installDom();
  return Object.assign(dom, {
    /** The shadow root of the last layer put on the page. */
    layerRoot: () => (dom.document.body.children.at(-1) as FakeElement).shadowRoot as unknown as FakeElement,
  });
}

const ageScreen = (extra: Partial<Extract<UiScreen, { kind: 'age' }>> = {}): UiScreen => ({
  kind: 'age',
  order: 'dmy',
  years: [2012, 2011, 2010],
  termsUrl: 'https://example.com/terms',
  privacyUrl: 'https://example.com/privacy',
  signIn: false,
  problem: null,
  ...extra,
});

const card = (label: string, newer: boolean, extra: Partial<SaveCard> = {}): SaveCard => ({ label, newer, when: 'today', size: '2 KB', summary: null, ...extra });
const buttonsOf = (root: FakeElement): FakeElement[] => root.querySelectorAll('button');
const named = (root: FakeElement, name: string): FakeElement => root.querySelectorAll('select').find((s) => (s as unknown as { name: string }).name === name)!;

test('the age screen follows the date order, trims the days of a short month and answers with what the player chose (control: a 31-day month keeps its days)', async () => {
  const dom = page();
  try {
    const dialog = domHost().show(ageScreen());
    const root = dom.layerRoot();
    assert.deepEqual(root.querySelectorAll('select').map((s) => (s as unknown as { name: string }).name), ['day', 'month', 'year'], 'the order the screen names');
    const day = named(root, 'day');
    const month = named(root, 'month');
    const year = named(root, 'year');
    assert.equal(year.options.length, 4, 'a blank option and the three years');
    year.value = '2011';
    month.value = '2';
    year.dispatch(makeEvent('change'));
    assert.equal(day.options.find((o) => o.value === '30')!.disabled, true);
    assert.equal(day.options.find((o) => o.value === '28')!.disabled, false);
    month.value = '1';
    month.dispatch(makeEvent('change'));
    assert.equal(day.options.find((o) => o.value === '31')!.disabled, false, 'control: January keeps its 31 days');
    month.value = '2';
    day.value = '30';
    month.dispatch(makeEvent('change'));
    assert.equal(day.value, '', 'a day the month does not have is cleared');
    day.value = '5';
    root.querySelector('input')!.checked = true;
    buttonsOf(root).find((b) => b.textContent === UI_TEXTS['age.continue'])!.click();
    assert.deepEqual(await dialog.answer, { kind: 'birth', year: 2011, month: 2, day: 5, accepted: true });
    assert.equal(root.querySelectorAll('a').length, 2, 'the terms and privacy links');
    dialog.close();
    assert.equal(dom.document.body.children.length, 0, 'the layer is taken away');
  } finally {
    dom.restore();
  }
});

test('the age screen shows the problem it is told, offers the sign-in only when asked and answers it (control: neither without them)', async () => {
  const dom = page();
  try {
    const plain = domHost().show(ageScreen());
    assert.equal(dom.layerRoot().querySelectorAll('.problem').length, 0);
    assert.equal(buttonsOf(dom.layerRoot()).some((b) => b.className === 'ghost'), false);
    plain.close();
    const asked = domHost().show(ageScreen({ problem: 'accept', signIn: true }));
    const root = dom.layerRoot();
    assert.equal(root.querySelector('.problem')!.textContent, UI_TEXTS['age.acceptNeeded']);
    buttonsOf(root).find((b) => b.className === 'ghost')!.click();
    assert.deepEqual(await asked.answer, { kind: 'signIn' });
    const invalid = domHost().show(ageScreen({ problem: 'invalid' }));
    assert.equal(dom.layerRoot().querySelector('.problem')!.textContent, UI_TEXTS['age.invalid']);
    invalid.close();
  } finally {
    dom.restore();
  }
});

test('the terms and the underage screens answer their one button', async () => {
  const dom = page();
  try {
    const terms = domHost().show({ kind: 'terms', termsUrl: 'https://example.com/t', privacyUrl: 'https://example.com/p' });
    assert.equal(dom.layerRoot().querySelectorAll('a').length, 2);
    buttonsOf(dom.layerRoot())[0]!.click();
    assert.deepEqual(await terms.answer, { kind: 'accept' });
    const under = domHost().show({ kind: 'underage' });
    assert.match(dom.layerRoot().textContent, new RegExp(UI_TEXTS['underage.title'].slice(0, 8)));
    buttonsOf(dom.layerRoot())[0]!.click();
    assert.deepEqual(await under.answer, { kind: 'offline' });
  } finally {
    dom.restore();
  }
});

test('the conflict screen marks the newer save, lets the player pick the other and answers the pick (control: the newer one is picked until they choose)', async () => {
  const dom = page();
  try {
    const first = domHost().show({ kind: 'conflict', slot: 'main', cards: [card('This device', true), card('Cloud', false, { summary: { title: 'Chapter 3', lines: ['Level 2'], image: 'https://img.example/s.png' } as never })] });
    const root = dom.layerRoot();
    const saves = root.querySelectorAll('button.save');
    assert.deepEqual(saves.map((s) => s.getAttribute('aria-pressed')), ['true', 'false']);
    assert.equal(root.querySelectorAll('.tag').length, 1);
    assert.equal(root.querySelectorAll('.save img').length, 1);
    buttonsOf(root).find((b) => b.textContent === UI_TEXTS['conflict.keep'])!.click();
    assert.deepEqual(await first.answer, { kind: 'keep', card: 0 });
    const second = domHost().show({ kind: 'conflict', slot: 'main', cards: [card('This device', false), card('Cloud', true)] });
    const again = dom.layerRoot().querySelectorAll('button.save');
    assert.deepEqual(again.map((s) => s.getAttribute('aria-pressed')), ['false', 'true']);
    again[0]!.click();
    assert.deepEqual(again.map((s) => s.getAttribute('aria-pressed')), ['true', 'false']);
    buttonsOf(dom.layerRoot()).find((b) => b.textContent === UI_TEXTS['conflict.keep'])!.click();
    assert.deepEqual(await second.answer, { kind: 'keep', card: 0 });
  } finally {
    dom.restore();
  }
});

test('the error screen shows the message, offers a retry only when it can retry, and always lets the player go on', async () => {
  const dom = page();
  try {
    const retry = domHost().show({ kind: 'error', message: 'No connection', retry: true });
    const root = dom.layerRoot();
    assert.equal(root.querySelector('.problem')!.textContent, 'No connection');
    assert.equal(buttonsOf(root).length, 2);
    buttonsOf(root)[0]!.click();
    assert.deepEqual(await retry.answer, { kind: 'retry' });
    const only = domHost().show({ kind: 'error', message: 'Gone', retry: false });
    const buttons = buttonsOf(dom.layerRoot());
    assert.equal(buttons.length, 1);
    buttons[0]!.click();
    assert.deepEqual(await only.answer, { kind: 'continue' });
  } finally {
    dom.restore();
  }
});

test('the crash form keeps what the player wrote, sends only a non-empty text and shows why the last answer did not go (control: cancel goes on)', async () => {
  const dom = page();
  try {
    const empty = domHost().show({ kind: 'crash', problem: 'Try again', text: '' });
    const root = dom.layerRoot();
    assert.equal(root.querySelector('.problem')!.textContent, 'Try again');
    const area = root.querySelector('textarea')!;
    const [cancel, send] = buttonsOf(root) as [FakeElement, FakeElement];
    assert.equal(send.disabled, true);
    area.value = '  ';
    area.dispatch(makeEvent('input'));
    assert.equal(send.disabled, true);
    area.value = 'I was in the cave';
    area.dispatch(makeEvent('input'));
    assert.equal(send.disabled, false);
    send.click();
    assert.deepEqual(await empty.answer, { kind: 'send', text: 'I was in the cave' });
    const kept = domHost().show({ kind: 'crash', problem: null, text: 'before' });
    assert.equal(dom.layerRoot().querySelector('textarea')!.value, 'before');
    assert.equal(buttonsOf(dom.layerRoot())[1]!.disabled, false);
    assert.equal(dom.layerRoot().querySelectorAll('.problem').length, 0);
    buttonsOf(dom.layerRoot())[0]!.click();
    assert.deepEqual(await kept.answer, { kind: 'continue' });
    void cancel;
  } finally {
    dom.restore();
  }
});

test('a dialog keeps the focus inside it with Tab and gives it back to the page when it closes (control: Tab in the middle moves on by itself)', async () => {
  const dom = page();
  try {
    const outside = dom.document.createElement('button');
    outside.focus();
    const dialog = domHost().show({ kind: 'error', message: 'x', retry: true });
    const root = dom.layerRoot();
    const [first, last] = buttonsOf(root) as [FakeElement, FakeElement];
    assert.equal(first.focused, true, 'the first control has the focus');
    const shell = root.querySelector('.backdrop')!;
    let blocked = 0;
    const tab = (shift: boolean) => shell.dispatch(makeEvent('keydown', { key: 'Tab', shiftKey: shift, preventDefault: () => (blocked += 1) }));
    last.focus();
    tab(false);
    assert.equal(blocked, 1, 'Tab on the last control is held back');
    assert.equal(dom.document.focused, first);
    tab(true);
    assert.equal(blocked, 2, 'Shift+Tab on the first control is held back');
    assert.equal(dom.document.focused, last);
    tab(false);
    assert.equal(blocked, 3);
    dom.document.focused = null;
    shell.dispatch(makeEvent('keydown', { key: 'Enter' }));
    assert.equal(blocked, 3, 'another key is left alone');
    first.focus();
    tab(false);
    assert.equal(blocked, 3, 'control: Tab from the first control moves on by itself');
    dialog.close();
    assert.equal(dom.document.focused, outside);
  } finally {
    dom.restore();
  }
});

test('the reminder and the crash question are corner prompts: each answers its button, goes by itself as later after 20 seconds and takes itself away', async () => {
  const dom = page();
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const host = domHost();
    const remind = host.remind();
    const [later, link] = buttonsOf(dom.layerRoot()) as [FakeElement, FakeElement];
    assert.equal(later.textContent, UI_TEXTS['reminder.later']);
    link.click();
    assert.equal(await remind.answer, 'link');
    await Promise.resolve();
    assert.equal(dom.document.body.children.length, 0, 'taken away once answered');
    const quiet = host.remind();
    mock.timers.tick(20_000);
    assert.equal(await quiet.answer, 'later');
    const ask = host.askCrash!();
    buttonsOf(dom.layerRoot())[1]!.click();
    assert.equal(await ask.answer, 'tell');
    const lazy = host.askCrash!();
    lazy.close();
    assert.equal(await lazy.answer, 'later');
    const second = host.askCrash!();
    buttonsOf(dom.layerRoot())[0]!.click();
    assert.equal(await second.answer, 'later');
  } finally {
    mock.timers.reset();
    dom.restore();
  }
});

test('a notice goes by itself after four seconds', () => {
  const dom = page();
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    domHost().notice!('Sent. Thanks.');
    assert.equal(dom.layerRoot().querySelector('.toast')!.textContent, 'Sent. Thanks.');
    mock.timers.tick(3_999);
    assert.equal(dom.document.body.children.length, 1);
    mock.timers.tick(1);
    assert.equal(dom.document.body.children.length, 0);
  } finally {
    mock.timers.reset();
    dom.restore();
  }
});
