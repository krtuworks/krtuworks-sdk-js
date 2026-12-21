import type { AnnouncementAction, AnnouncementScreen, InboxAnnouncement } from '../../announcements.js';
import { textFor, type UiTextKey } from '../texts.js';
import { ICON, Input, Pictures, buttonBody, h, openTarget, picture, screenSignature, trap, type AnnouncementDrawing, type El } from './draw.js';

/**
 * The "Announcements" section on an open screen: the list (newest first, unread marked), one announcement read
 * in full, an offline copy marked as possibly out of date with its buttons off. Resolves with the action of a
 * pressed button, or null when the player closed it.
 */
export function announcementInbox(d: AnnouncementDrawing, screen: AnnouncementScreen, options: { stale: boolean }): Promise<AnnouncementAction | null> {
  return new InboxView(d, screen, options.stale).open();
}

class InboxView {
  private readonly pictures = new Pictures(() => this.draw());
  private readonly t = (key: UiTextKey, vars?: Record<string, string>) => textFor(this.d.texts, key, vars);
  private readonly root: ShadowRoot;
  private readonly remove: () => void;
  private readonly box: El;
  private readonly read: Set<string>;
  private readonly day: Intl.DateTimeFormat;
  private opened: string | null = null;
  private lastRow: string | null = null;
  private focusedView: string | null | undefined;
  private drawnSignature = '';
  private busy: string | null = null;
  private settle: (a: AnnouncementAction | null) => void = () => undefined;
  private input!: Input;
  private stopChange: () => void = () => undefined;

  constructor(
    private readonly d: AnnouncementDrawing,
    private readonly screen: AnnouncementScreen,
    private readonly stale: boolean,
  ) {
    const { root, remove } = d.layer();
    this.root = root;
    this.remove = remove;
    this.box = h('section', { className: 'box', role: 'dialog', 'aria-modal': 'true', 'aria-label': this.t('ann.title'), tabindex: '-1' });
    root.append(h('div', { className: 'kw backdrop' }, this.box));
    this.read = new Set(screen.items.filter((i) => (i as InboxAnnouncement).read).map((i) => i.id));
    this.day = new Intl.DateTimeFormat(d.locale, { month: 'short', day: 'numeric' });
  }

  /** Starts listening and draws the list; resolves when the section ends. */
  open(): Promise<AnnouncementAction | null> {
    const done = new Promise<AnnouncementAction | null>((resolve) => (this.settle = resolve));
    window.addEventListener('keydown', this.onKey, true);
    this.input = new Input(() => this.draw(), {
      a: () => (this.root.activeElement?.tagName === 'BUTTON' ? (this.root.activeElement as HTMLButtonElement).click() : this.moveRow(0)),
      b: () => (this.opened ? this.back() : this.close()),
      up: () => this.moveRow(-1),
      down: () => this.moveRow(1),
    });
    this.stopChange = this.screen.onChange(() => {
      // A check that found nothing changed leaves the section as it is (the scroll and the focus stay).
      if (this.screen.isOpen && screenSignature(this.screen) !== this.drawnSignature) this.draw();
    });
    this.draw();
    return done;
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

  private back(): void {
    this.lastRow = this.opened;
    this.opened = null;
    this.screen.show(null);
    this.draw();
  }

  private openItem(id: string): void {
    this.opened = id;
    this.read.add(id);
    this.screen.show(id);
    this.draw();
  }

  private async press(id: string): Promise<void> {
    const { screen } = this;
    if (this.busy || !screen.button(id)) return;
    this.busy = id;
    this.draw();
    const action = await screen.press(id);
    this.busy = null;
    if (action) {
      openTarget(action);
      return this.finish(action);
    }
    if (!screen.isOpen) return this.finish(null);
    if (!screen.items.some((i) => i.id === id)) {
      this.opened = null;
      this.d.notice(this.t('ann.gone'));
    }
    this.draw();
  }

  private draw(): void {
    const { box, screen, t } = this;
    const pad = this.input.pad;
    this.drawnSignature = screenSignature(screen);
    box.replaceChildren();
    const x = h('button', { type: 'button', className: 'ib', 'aria-label': t('ann.close'), html: pad ? '<span class="glyph">B</span>' : ICON.close, onclick: this.close });
    const stale = this.stale && screen.stale ? h('div', { className: 'stale', role: 'status', html: ICON.offline }, t('ann.stale')) : null;
    const item = this.opened ? screen.items.find((i) => i.id === this.opened) : undefined;
    if (!item) {
      this.opened = null;
      this.drawList(x, stale);
      return;
    }
    this.drawRead(item.id, x, stale, pad);
  }

  /** The list: newest first, unread marked; an empty one says so. */
  private drawList(x: El, stale: El | null): void {
    const { box, screen, t } = this;
    box.append(h('header', { className: 'head' }, h('h1', { text: t('ann.title') }), x));
    if (stale) box.append(stale);
    box.classList.toggle('bare', screen.items.length === 0);
    if (!screen.items.length) {
      box.append(h('div', { className: 'empty', text: t('ann.empty') }));
      return;
    }
    const list = h('ul', { className: 'list' });
    for (const it of screen.items) {
      const unread = !this.read.has(it.id);
      const thumb = it.image ? h('span', { className: 'thumb' }, h('img', { src: it.image.url, alt: '' })) : h('span', { className: 'thumb', html: ICON.megaphone });
      const row = h('button', { type: 'button', className: unread ? 'row unread' : 'row', 'data-id': it.id, onclick: () => this.openItem(it.id) }, thumb, h('span', { className: 'tt' }, h('b', { text: it.title }), h('small', { text: this.day.format(new Date(it.startsAt)) })), h('span', { className: 'udot', 'aria-label': unread ? t('ann.unread') : null }));
      list.append(h('li', {}, row));
    }
    box.append(list);
    if (this.focusedView !== null) {
      this.focusedView = null;
      const again = this.lastRow ? box.querySelector<El>(`.row[data-id="${CSS.escape(this.lastRow)}"]`) : null;
      (again ?? box).focus({ preventScroll: true });
    }
  }

  /** One announcement in full, with its button. */
  private drawRead(id: string, x: El, stale: El | null, pad: boolean): void {
    const { box, screen, t } = this;
    const item = screen.items.find((i) => i.id === id)!;
    box.classList.remove('bare');
    const backButton = h('button', { type: 'button', className: 'ib', 'aria-label': t('ann.back'), html: ICON.back, onclick: () => this.back() });
    box.append(h('header', { className: 'head sub' }, backButton, h('h1', { text: t('ann.title') }), x));
    if (stale) box.append(stale);
    const body = h('div', { className: 'read' });
    const pic = picture(item, this.pictures.of(item));
    if (pic) body.append(pic);
    body.append(h('h2', { text: item.title }), h('time', { datetime: item.startsAt, text: this.day.format(new Date(item.startsAt)) }), h('p', { className: 'body', text: item.body }));
    box.append(body);
    const button = screen.button(item.id) ?? (screen.uncertain(item.id) ? item.button : null);
    let primary: El | null = null;
    if (button) {
      const off = screen.uncertain(item.id);
      const isBusy = this.busy === item.id;
      primary = h('button', { type: 'button', className: isBusy ? 'primary busy' : 'primary', disabled: off, 'aria-busy': isBusy ? 'true' : null, onclick: () => void this.press(item.id) }, ...buttonBody(button.label, button.kind, pad, isBusy));
      box.append(h('div', { className: 'foot' }, primary, off ? h('p', { className: 'hint', text: t('ann.stale') }) : null));
    }
    if (this.focusedView !== item.id) {
      this.focusedView = item.id;
      ((primary && !(primary as HTMLButtonElement).disabled ? primary : backButton) as El).focus();
    }
  }

  private moveRow(step: number): void {
    const rows = Array.from(this.box.querySelectorAll<El>('.row'));
    if (!rows.length) return;
    const i = rows.indexOf(this.root.activeElement as El);
    rows[Math.max(0, Math.min(rows.length - 1, i < 0 ? 0 : i + step))]!.focus();
  }

  /** In the capture phase, and the keys the section uses stop here: the game under it never sees them. */
  private readonly onKey = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') {
      if (this.opened) this.back();
      else this.close();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      this.moveRow(e.key === 'ArrowDown' ? 1 : -1);
      e.preventDefault();
    } else if (e.key === 'Tab') trap(e, this.root, this.box);
    else return;
    e.stopPropagation();
  };
}
