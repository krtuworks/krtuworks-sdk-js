import type { Announcements } from '../announcements.js';
import { buttonAt } from './parse.js';
import { PRESS_CHECK_MS } from './timing.js';
import type { AnnouncementAction, AnnouncementButton, AnnouncementCheck, AnnouncementItem, AnnouncementSurface } from './types.js';

interface ScreenEntry {
  item: AnnouncementItem;
  /** The server confirmed it on this screen at least once: until then its button does nothing (it may have been withdrawn on the way). */
  checked: boolean;
  /** Not confirmed by the server lately (deferred, or no answer within the round): its button does not work. */
  uncertain: boolean;
  /** The newest request whose answer was applied to this entry. */
  applied: number;
}

/**
 * An open window or "Announcements" section. While it is open its announcements are checked by id every
 * `openRefreshSeconds` (the first round at once), each round within `60 - openRefreshSeconds` seconds: a
 * withdrawn, ended or hidden one leaves the screen, a visible one takes its current text and button, one
 * that could not be confirmed keeps its place with its button off. A button press asks the server first (at
 * most 2 seconds) and opens at most once. Answers are applied per announcement, newest request first: an
 * older answer never brings back what a newer one took away. A window may show an announcement withdrawn just
 * before it opened until the first check (at once) takes it away; its button does nothing before that check.
 */
export class AnnouncementScreen {
  private readonly entries: ScreenEntry[];
  private readonly listeners = new Set<() => void>();
  private requests = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private roundStarted = 0;
  private open = true;
  private shown: string | null = null;
  /** A press already gave its action: a screen gives at most one. */
  private acted = false;
  private readonly closeWaiters = new Set<() => void>();

  /** @internal */
  constructor(
    private readonly owner: Announcements,
    private readonly subject: string,
    readonly surface: AnnouncementSurface,
    items: readonly AnnouncementItem[],
    stale = false,
  ) {
    this.entries = items.map((item) => ({ item, checked: false, uncertain: stale, applied: 0 }));
    this.fromCopy = stale;
  }

  private fromCopy: boolean;

  /** True while the screen shows an offline copy (a section opened without an answer): cleared by the first successful read. */
  get stale(): boolean {
    return this.fromCopy;
  }

  /** The announcements on the screen now, in order. */
  get items(): AnnouncementItem[] {
    return this.entries.map((e) => e.item);
  }

  get isOpen(): boolean {
    return this.open;
  }

  /** The page (window) or the announcement (section) the player has open now. */
  get current(): string | null {
    return this.shown;
  }

  /** True when the announcement could not be confirmed lately: show "may not be up to date", its button off. */
  uncertain(id: string): boolean {
    return this.entries.find((e) => e.item.id === id)?.uncertain ?? false;
  }

  /** The button to draw for the announcement now: none after its end or while it is uncertain. */
  button(id: string): AnnouncementButton | null {
    const entry = this.entries.find((e) => e.item.id === id);
    if (!entry || entry.uncertain) return null;
    return buttonAt(entry.item, this.owner.serverNow());
  }

  /** True once a check of this screen confirmed the announcement (a press before that waits for it). */
  confirmed(id: string): boolean {
    return this.entries.find((e) => e.item.id === id)?.checked ?? false;
  }

  /** Called whenever the screen's announcements change (one left, a text or button changed, one became uncertain). */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private changed(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // the app's listener
      }
    }
  }

  /**
   * The player is on this page (window: seen, once per page) or opened this announcement (section: read). Null: the
   * player left it (back to the list), so a press still waiting for its answer opens nothing.
   */
  show(id: string | null): void {
    if (id === null) {
      if (this.open) this.shown = null;
      return;
    }
    if (!this.open || !this.entries.some((e) => e.item.id === id)) return;
    this.shown = id;
    void this.owner.markSeen(id, this.surface).catch(() => undefined);
  }

  /**
   * The player pressed the button of `id`. The server is asked first (at most 2 seconds): the action comes back
   * only while the announcement is still there with a button, the screen is still open and the player still on
   * it, and with the button's CURRENT target. Null: open nothing; show "This announcement is no longer available"
   * (or nothing for a screen that closed). A screen gives at most one action: the press that gets it closes the
   * screen (a window also closes the pages looked at). A press before the screen's first check confirmed the
   * announcement waits for that check (it leaves, turns uncertain or is confirmed), then asks as above. A press the
   * server does not answer in time leaves the announcement uncertain: its button off until a round confirms it.
   */
  async press(id: string): Promise<AnnouncementAction | null> {
    let entry = this.entries.find((e) => e.item.id === id);
    if (!this.open || this.acted || !entry || !this.button(id)) return null;
    if (!entry.checked) {
      await this.firstCheck(id);
      entry = this.entries.find((e) => e.item.id === id);
      if (!this.open || this.acted || !entry || !entry.checked || !this.button(id)) return null;
    }
    const request = (this.requests += 1);
    let answer: AnnouncementCheck | undefined;
    await this.owner.checkTickets(this.subject, [{ id, ticket: entry.item.ticket, surface: this.surface }], PRESS_CHECK_MS, (results) => {
      answer = results.find((r) => r.id === id);
      if (answer) this.apply(answer, request);
    });
    const checked = answer;
    if (!checked && this.open) {
      const still = this.entries.find((e) => e.item.id === id);
      if (still && still.applied < request && !still.uncertain) {
        still.uncertain = true;
        this.changed();
      }
    }
    if (!this.open || this.acted || this.shown !== id || this.owner.subjectNow !== this.subject || !checked || checked.state !== 'visible' || !checked.item) return null;
    // The action comes from the entry as the screen holds it now: a newer check that took the button off, changed its target or
    // made the announcement uncertain has already been applied, and this older answer must not open what it said.
    const current = this.entries.find((e) => e.item.id === id);
    if (!current || current.uncertain || !current.checked || current.applied < request) return null;
    const button = buttonAt(current.item, this.owner.serverNow());
    if (!button) return null;
    // The action is taken and the screen closed in one step, before anything is awaited: no second press, no other screen state, gets one.
    this.acted = true;
    const seen = this.entries.map((e) => e.item.id);
    this.dispose();
    await this.owner.click(id, this.surface).catch(() => undefined);
    if (this.surface === 'popup') await this.owner.close(seen, 'popup').catch(() => undefined);
    if (this.owner.subjectNow !== this.subject) return null;
    return { id, kind: button.kind, target: button.target };
  }

  /** Waits until a check decides `id` (confirmed, uncertain or gone), the screen closes, or a round's budget passes. */
  private firstCheck(id: string): Promise<void> {
    return new Promise((resolve) => {
      const decided = () => {
        const entry = this.entries.find((e) => e.item.id === id);
        return !this.open || !entry || entry.checked || entry.uncertain;
      };
      if (decided()) return resolve();
      const done = () => {
        stop();
        clearTimeout(timer);
        this.closeWaiters.delete(done);
        resolve();
      };
      const stop = this.onChange(() => {
        if (decided()) done();
      });
      const timer = setTimeout(done, (60 - this.owner.refreshSeconds) * 1000 + PRESS_CHECK_MS);
      this.closeWaiters.add(done);
    });
  }

  /** Closes the screen; a window closes the pages the player looked at. */
  close(): void {
    if (!this.open) return;
    const seen = this.surface === 'popup' ? this.entries.map((e) => e.item.id) : [];
    this.dispose();
    if (this.surface === 'popup') void this.owner.close(seen, 'popup').catch(() => undefined);
  }

  /** @internal Stops without closing anything (another player came in, the SDK stopped). */
  dispose(): void {
    this.open = false;
    for (const wake of [...this.closeWaiters]) wake();
    this.closeWaiters.clear();
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.owner.screenClosed(this);
  }

  /** @internal */
  start(): void {
    this.schedule(0);
  }

  private schedule(delayMs: number): void {
    if (!this.open) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.round(), delayMs);
    (this.timer as { unref?: () => void }).unref?.();
  }

  /** One refresh round: uncertain ones asked first, all within the round's budget; what stays unanswered turns uncertain. */
  async round(): Promise<void> {
    if (!this.open) return;
    this.roundStarted = Date.now();
    const refresh = this.owner.refreshSeconds;
    if (this.owner.modulesOff) {
      this.schedule(refresh * 1000);
      return;
    }
    const request = (this.requests += 1);
    const order = [...this.entries].sort((a, b) => Number(b.uncertain) - Number(a.uncertain));
    const answered = new Set<string>();
    await this.owner
      .checkTickets(
        this.subject,
        order.map((e) => ({ id: e.item.id, ticket: e.item.ticket, surface: this.surface })),
        (60 - refresh) * 1000,
        (results) => {
          for (const r of results) {
            answered.add(r.id);
            this.apply(r, request);
          }
        },
      )
      .catch(() => undefined);
    let changed = false;
    for (const e of this.entries) {
      if (!answered.has(e.item.id) && e.applied < request && !e.uncertain) {
        e.uncertain = true;
        changed = true;
      }
    }
    if (changed) this.changed();
    // The next round counts from this one's start.
    this.schedule(Math.max(0, this.roundStarted + this.owner.refreshSeconds * 1000 - Date.now()));
  }

  private apply(result: AnnouncementCheck, request: number): void {
    const index = this.entries.findIndex((e) => e.item.id === result.id);
    if (index < 0 || !this.open) return;
    const entry = this.entries[index]!;
    if (request <= entry.applied) return;
    entry.applied = request;
    if (result.state === 'visible' && result.item) {
      entry.item = result.item;
      entry.uncertain = false;
      entry.checked = true;
    } else if (result.state === 'deferred') {
      entry.uncertain = true;
    } else {
      this.entries.splice(index, 1);
      if (this.shown === result.id) this.shown = null;
    }
    this.changed();
  }

  /** @internal The module went off (the screen empties) or on again (checks resume). */
  moduleChanged(on: boolean): void {
    if (!this.open) return;
    if (!on) {
      this.entries.splice(0);
      this.shown = null;
      this.changed();
      return;
    }
    this.schedule(0);
  }

  /** @internal An open section reads the inbox again (the app came back to the foreground). */
  async reload(): Promise<void> {
    if (!this.open || this.surface !== 'inbox') return;
    const fresh = await this.owner.inbox();
    if (!this.open || fresh.stale) return;
    this.fromCopy = false;
    const request = (this.requests += 1);
    this.entries.splice(0, this.entries.length, ...fresh.items.map((item) => ({ item, checked: false, uncertain: false, applied: request })));
    this.schedule(0);
    if (this.shown && !this.entries.some((e) => e.item.id === this.shown)) this.shown = null;
    this.changed();
  }
}
