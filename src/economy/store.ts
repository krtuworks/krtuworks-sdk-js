import type { Api } from '../api.js';
import { KrtuworksError } from '../errors.js';
import { uuidV7 } from '../ids.js';
import { withLock } from '../locks.js';
import type { KrtuStore } from '../store.js';
import { DEFAULT_SLOT_GROUP, FILL_RETRY_BASE_MS, FILL_RETRY_CAP_MS, FLIGHT_LIFETIME_MS, type EconomyInventory, type Flight, type Kept, type PendingFill, type Raw, type SlotFillResult, type Verdict } from './model.js';
import { groupOf, inventoryOf, rawSlotsOf, slotKey, text, withSlot } from './parse.js';
import { seasonNamesOf, withSeasonNames } from './seasonNames.js';
import { eachOf } from '../playerData.js';

export interface KeptDeps {
  clientId: string;
  store: KrtuStore;
  api: Api;
  subject: () => string | null;
  /** A pending fill older than this is dropped, not sent again. */
  pendingMaxAgeMs: number;
  /** The language names are read in (the season's name); null reads the English ones. */
  locale: string | null;
}

/**
 * Whether a failed write may have been committed by the server: anything but a refusal that was answered (4xx) or
 * a failure before the request was sent. A cut or missing answer, a timeout and a 5xx leave it unknown.
 */
export function mayHaveReachedServer(err: unknown): boolean {
  if (!(err instanceof KrtuworksError)) return true;
  if (err.authLayer || err.code === 'signed_out') return false;
  if (err.code === 'network_error') return true;
  return !(err.status >= 400 && err.status < 500);
}

/** Waits before the next send of a write: the first repeat comes after a short wait, each later one after double, up to the cap. */
export function retryPause(sent: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.min(FILL_RETRY_BASE_MS * 2 ** (sent - 1), FILL_RETRY_CAP_MS)));
}

/**
 * The inventory copy kept on this device for the player, the requests in flight beside it, the fills whose end
 * is not known, and the listeners told when the copy changes. Every write to them takes the owner's lock, which
 * is shared by every tab and every SDK instance on the same store.
 */
export class EconomyKept {
  private readonly listeners = new Set<(inventory: EconomyInventory) => void>();

  constructor(private readonly d: KeptDeps) {}

  private key(subject: string): string {
    return `krtu:${this.d.clientId}:economy:${subject}`;
  }

  /** The kept copy as this instance's language reads it: the copy's money, the season names of its own language. */
  private shown(kept: Kept): Raw {
    return kept.names ? withSeasonNames(kept.inventory, kept.names[this.d.locale ?? '']?.seasons ?? {}) : kept.inventory;
  }

  private flightsKey(subject: string): string {
    return `${this.key(subject)}:flights`;
  }

  private pendingKey(subject: string): string {
    return `${this.key(subject)}:pending`;
  }

  /** The account is gone: the copy and what is kept beside it (requests in flight, pending fills) go. */
  async delete(owner: string): Promise<void> {
    const key = this.key(owner);
    await this.locked(owner, async () => {
      await eachOf(
        (await this.d.store.keys(key)).filter((name) => name === key || name.startsWith(`${key}:`)),
        (name) => this.d.store.delete(name),
      );
    });
  }

  /** Runs `body` under the owner's lock. */
  locked<T>(owner: string, body: () => Promise<T>): Promise<T> {
    return withLock(`${this.key(owner)}:lock`, body);
  }

  /** The signed-in player, or `signed_out`. */
  player(): string {
    const subject = this.d.subject();
    if (!subject) throw new KrtuworksError('signed_out', 'No player is signed in.');
    return subject;
  }

  /** Called with the inventory each time a server answer replaced the copy kept on this device. */
  onChanged(listener: (inventory: EconomyInventory) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private tell(owner: string, fresh: EconomyInventory): void {
    // The answer is the owner's: another player who signed in meanwhile hears nothing of it.
    if (this.d.subject() !== owner) return;
    for (const listener of this.listeners) {
      try {
        listener(fresh);
      } catch {
        // the app's listener
      }
    }
  }

  // ── The pending fills ──────────────────────────────────────────────────────

  private async storedPending(owner: string): Promise<PendingFill[]> {
    return (await this.d.store.get<PendingFill[]>(this.pendingKey(owner))) ?? [];
  }

  /** A record is sendable while it is younger than the age limit; one made in the future (the device clock was set back) is expired. */
  young(fill: PendingFill): boolean {
    if (typeof fill.createdAt !== 'number') return false;
    const age = Date.now() - fill.createdAt;
    return age >= 0 && age < this.d.pendingMaxAgeMs;
  }

  /** The pending fills that may still be sent again (younger than the age limit). */
  async pendingOf(owner: string): Promise<PendingFill[]> {
    return (await this.storedPending(owner)).filter((p) => this.young(p));
  }

  private async pendingSlots(owner: string): Promise<Set<string>> {
    return new Set((await this.pendingOf(owner)).map((p) => slotKey(groupOf(p), p.index)));
  }

  private async writePending(owner: string, rest: PendingFill[]): Promise<void> {
    if (rest.length) await this.d.store.set(this.pendingKey(owner), rest);
    else await this.d.store.delete(this.pendingKey(owner));
  }

  /** Removes the fill `requestId`; `tellIt`: the copy is told again without the slot's pending mark (a fill that ended with a result was told with it). */
  async dropPending(owner: string, requestId: string, tellIt: boolean): Promise<void> {
    await this.locked(owner, async () => {
      await this.writePending(owner, (await this.storedPending(owner)).filter((p) => p.requestId !== requestId));
    });
    if (tellIt) await this.announce(owner);
  }

  /**
   * Removes the pending fills older than the age limit: the server's truth is read instead. The copy is marked to be read
   * again, so a fill never builds on a view from before a commit the dropped fill may have made.
   */
  async dropExpired(owner: string): Promise<void> {
    const dropped = await this.locked(owner, async () => {
      const all = await this.storedPending(owner);
      const live = all.filter((p) => this.young(p));
      if (live.length === all.length) return false;
      await this.writePending(owner, live);
      const kept = await this.d.store.get<Kept>(this.key(owner));
      if (kept) await this.d.store.set(this.key(owner), { ...kept, resync: true } satisfies Kept);
      return true;
    });
    if (dropped) await this.announce(owner);
  }

  /** Tells the listeners the kept copy again, with the slots whose fill is pending as they are now. */
  async announce(owner: string): Promise<void> {
    const kept = await this.d.store.get<Kept>(this.key(owner));
    if (kept) this.tell(owner, inventoryOf(this.shown(kept), kept.resync === true, await this.pendingSlots(owner)));
  }

  /** The copy of the inventory kept on this device (`stale: true`), or null when there is none for this player. */
  async keptInventory(): Promise<EconomyInventory | null> {
    const subject = this.d.subject();
    if (!subject) return null;
    const kept = await this.d.store.get<Kept>(this.key(subject));
    return kept && this.d.subject() === subject ? inventoryOf(this.shown(kept), true, await this.pendingSlots(subject)) : null;
  }

  /** Whether the kept copy is marked to be read again. */
  async copyNeedsRead(owner: string): Promise<boolean> {
    return (await this.d.store.get<Kept>(this.key(owner)))?.resync === true;
  }

  /** Whether a copy is kept for `owner`. */
  async hasCopy(owner: string): Promise<boolean> {
    return Boolean(await this.d.store.get<Kept>(this.key(owner)));
  }

  // ── The requests in flight ─────────────────────────────────────────────────

  /**
   * The next request number of `owner`'s inventory reads and fills on this device (every tab and every SDK instance
   * sharing the store): taken when the request is sent, so answers are ordered by when their requests started, not by
   * when they came back. The request is also entered in the shared list of requests in flight: two that overlap may
   * have been committed by the server in either order (see `finish`).
   */
  async begin(owner: string): Promise<number> {
    return this.locked(owner, async () => {
      const next = ((await this.d.store.get<number>(`${this.key(owner)}:seq`)) ?? 0) + 1;
      await this.d.store.set(`${this.key(owner)}:seq`, next);
      const now = Date.now();
      const others = ((await this.d.store.get<Flight[]>(this.flightsKey(owner))) ?? []).filter((f) => now - f.at < FLIGHT_LIFETIME_MS);
      await this.d.store.set(this.flightsKey(owner), [...others.map((f) => ({ ...f, overlapped: true })), { seq: next, at: now, overlapped: others.length > 0 }]);
      return next;
    });
  }

  /**
   * Takes request `seq` out of the requests in flight. A successful write (`succeeded`) marks every request still in flight as
   * having had a write finish during it. A request whose entry is gone (a process without Web Locks overwrote the shared list,
   * or the entry outlived FLIGHT_LIFETIME_MS) is treated as overlapped and written over: the list cannot vouch for it.
   */
  finish(owner: string, seq: number, succeeded = false): Promise<Verdict> {
    return this.locked(owner, () => this.leave(owner, seq, succeeded));
  }

  /** `finish` for a caller that holds the owner's lock already. */
  private async leave(owner: string, seq: number, succeeded: boolean): Promise<Verdict> {
    const flights = (await this.d.store.get<Flight[]>(this.flightsKey(owner))) ?? [];
    const mine = flights.find((f) => f.seq === seq);
    const rest = flights.filter((f) => f.seq !== seq).map((f) => (succeeded ? { ...f, wrote: true } : f));
    if (rest.length) await this.d.store.set(this.flightsKey(owner), rest);
    else await this.d.store.delete(this.flightsKey(owner));
    return mine ? { overlapped: mine.overlapped, wrote: mine.wrote === true } : { overlapped: true, wrote: true };
  }

  // ── The kept copy ──────────────────────────────────────────────────────────

  /**
   * Writes what `build` makes of the kept copy, under the copy's lock, when the answer of request `seq` is newer than
   * the one the copy holds; returns the inventory the copy holds afterwards and whether this answer was taken.
   */
  async keepIfNewer(
    owner: string,
    seq: number,
    build: (kept: Raw | null) => Raw | null,
    options: { carryResync?: boolean; unsure?: boolean; ended?: string } = {},
  ): Promise<{ inventory: EconomyInventory | null; taken: boolean }> {
    const outcome = await this.locked(owner, () => this.keepLocked(owner, seq, build, options.carryResync === true, null));
    return await this.told(owner, outcome, options.unsure === true, options.ended);
  }

  /**
   * `keepIfNewer` for a caller that holds the owner's lock already. `answer`: the server's answer of a read, whose season names
   * are kept under this instance's language even when the answer is too old to replace the copy; a fill's result has none.
   */
  private async keepLocked(owner: string, seq: number, build: (kept: Raw | null) => Raw | null, carryResync: boolean, answer: Raw | null): Promise<{ raw: Raw | null; taken: boolean }> {
    const kept = await this.d.store.get<Kept>(this.key(owner));
    const tag = this.d.locale ?? '';
    const named = (): Kept['names'] => (answer && (kept?.names?.[tag]?.seq ?? 0) < seq ? { ...kept?.names, [tag]: { seq, seasons: seasonNamesOf(answer) } } : kept?.names);
    if (kept && (kept.seq ?? 0) >= seq) {
      // a copy from before names were kept per language stays as it is: nothing says which language its names are in
      const names = kept.names ? named() : undefined;
      if (names && names !== kept.names) await this.d.store.set(this.key(owner), { ...kept, names } satisfies Kept);
      return { raw: this.shown(names ? { ...kept, names } : kept), taken: false };
    }
    const raw = build(kept?.inventory ?? null);
    if (!raw) return { raw: null, taken: false };
    const names = answer ? { ...kept?.names, [tag]: { seq, seasons: seasonNamesOf(answer) } } : kept?.names;
    await this.d.store.set(this.key(owner), { inventory: raw, at: text(raw.serverTime), seq, ...(names ? { names } : {}), ...(carryResync && kept?.resync ? { resync: true } : {}) } satisfies Kept);
    return { raw: answer ? raw : this.shown({ inventory: raw, at: '', names }), taken: true };
  }

  private async told(owner: string, outcome: { raw: Raw | null; taken: boolean }, unsure: boolean, ended?: string): Promise<{ inventory: EconomyInventory | null; taken: boolean }> {
    // `ended`: the fill whose result this answer is, still stored for a moment, is not pending any more.
    const pending = new Set((await this.pendingOf(owner)).filter((p) => p.requestId !== ended).map((p) => slotKey(groupOf(p), p.index)));
    const inventory = outcome.raw ? inventoryOf(outcome.raw, false, pending) : null;
    // An answer whose balance may be the older one is told as `stale` until the read that follows it has answered.
    if (outcome.taken && outcome.raw) this.tell(owner, inventoryOf(outcome.raw, unsure, pending));
    return { inventory, taken: outcome.taken };
  }

  /**
   * A read answered while a write finished (or that the flight list cannot vouch for), or while a fill's outcome is unknown,
   * may carry the view from before the write: it replaces nothing and clears no pending resync, which stays until a read that
   * started after the last write, and after every unknown fill has ended, has answered.
   * Without a copy the answer is shown but not kept.
   */
  private async setAsideLocked(owner: string, raw: Raw): Promise<EconomyInventory> {
    const current = await this.d.store.get<Kept>(this.key(owner));
    if (current) await this.d.store.set(this.key(owner), { ...current, resync: true } satisfies Kept);
    return inventoryOf(current ? this.shown(current) : raw, true, await this.pendingSlots(owner));
  }

  /**
   * Ends read `seq` with its answer: whether a write finished during the read and what is done with the answer are decided in
   * one section of the owner's lock, so a fill that finishes in between can never mark this read too late.
   */
  async answered(owner: string, seq: number, raw: Raw): Promise<EconomyInventory> {
    const outcome = await this.locked(owner, async () => {
      const { wrote } = await this.leave(owner, seq, false);
      const unknown = wrote || (await this.pendingOf(owner)).length > 0;
      return unknown ? { aside: await this.setAsideLocked(owner, raw) } : { kept: await this.keepLocked(owner, seq, () => raw, false, raw) };
    });
    if (outcome.aside) return outcome.aside;
    return (await this.told(owner, outcome.kept, false)).inventory ?? inventoryOf(raw, false, await this.pendingSlots(owner));
  }

  /** `GET /v1/me/economy`: the server's inventory, taken into the copy by `answered`. */
  async read(owner: string): Promise<EconomyInventory> {
    const seq = await this.begin(owner);
    let answer;
    try {
      answer = await this.d.api.player('/v1/me/economy', { owner, query: { locale: this.d.locale } });
    } catch (err) {
      await this.finish(owner, seq);
      throw err;
    }
    return this.answered(owner, seq, (answer.json ?? {}) as Raw);
  }

  async markResync(owner: string): Promise<void> {
    await this.locked(owner, async () => {
      const kept = await this.d.store.get<Kept>(this.key(owner));
      if (kept) await this.d.store.set(this.key(owner), { ...kept, resync: true } satisfies Kept);
    });
  }

  /** A fill's slot is written into a copy a newer answer holds, only while the copy still shows that slot empty at the version the fill named. */
  async keepFilledSlot(owner: string, result: SlotFillResult, emptyVersion: string): Promise<void> {
    const outcome = await this.locked(owner, async () => {
      const kept = await this.d.store.get<Kept>(this.key(owner));
      if (!kept) return null;
      const same = rawSlotsOf(kept.inventory, result.slot.group).some((s) => s.index === result.slot.index && s.state === 'EMPTY' && text(s.emptyVersion) === emptyVersion);
      const inventory = same ? withSlot(kept.inventory, result.slot) : kept.inventory;
      await this.d.store.set(this.key(owner), { ...kept, inventory, resync: true } satisfies Kept);
      return same ? this.shown({ ...kept, inventory }) : null;
    });
    if (outcome) this.tell(owner, inventoryOf(outcome, true, await this.pendingSlots(owner)));
  }

  // ── Claiming a slot ────────────────────────────────────────────────────────

  /**
   * One step under the store lock: the slot's live pending record (of this instance or of any sharing the store), or else, with
   * the inventory copy read, the new fill chosen from it and written as the slot's only record. The choice and the claim are one
   * step, so two instances never choose for the same slot from the same snapshot. `read`: the copy must be read first (none kept,
   * or one marked to be read again and not yet tried).
   */
  async claim(owner: string, group: string, index: number, itemKey: string, readTried: boolean): Promise<{ pending: PendingFill } | { fill: PendingFill } | { read: boolean }> {
    return this.locked(owner, async () => {
      const all = await this.storedPending(owner);
      const pending = all.find((p) => groupOf(p) === group && p.index === index && this.young(p));
      if (pending) return { pending };
      const held = await this.d.store.get<Kept>(this.key(owner));
      if (!held) return { read: false };
      if (held.resync && !readTried) return { read: true };
      const slot = rawSlotsOf(held.inventory, group).find((s) => s.index === index);
      if (!slot) throw new TypeError(`fillSlot: the inventory has no slot ${index} in the group ${group}`);
      const fill: PendingFill = { ...(group === DEFAULT_SLOT_GROUP ? {} : { group }), index, itemKey, emptyVersion: text(slot.emptyVersion), requestId: uuidV7(), createdAt: Date.now() };
      await this.d.store.set(this.pendingKey(owner), [...all.filter((p) => groupOf(p) !== group || p.index !== index), fill]);
      return { fill };
    });
  }
}
