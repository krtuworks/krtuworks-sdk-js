import type { Api } from './api.js';
import { KrtuworksError } from './errors.js';
import { uuidV7 } from './ids.js';
import { withLock } from './locks.js';
import type { KrtuStore } from './store.js';

/** A purchase's status, as the server names it. A value this SDK does not know is passed on as it came. */
export const PURCHASE_STATUSES = [
  'STARTING',
  'AWAITING_APPROVAL',
  'PROCESSING',
  'COMPLETED',
  'CANCELED',
  'EXPIRED',
  'FAILED',
  'NOT_COMPLETED',
  'REFUND_IN_PROGRESS',
  'REFUNDED',
] as const;
export type PurchaseStatus = (typeof PURCHASE_STATUSES)[number];

export type SlotState = 'EMPTY' | 'FILLED' | 'IN_MATCH' | 'CLOSED';

export interface EconomySlot {
  /** The number the player sees (1-12). */
  index: number;
  /** Grows each time the slot is emptied; a fill names the version it read. Decimal text. */
  emptyVersion: string;
  /** IN_MATCH: held by a match that is being settled; CLOSED: past the capacity and emptied. */
  state: SlotState;
  /** Tokens can fill it now. */
  fillable: boolean;
  item: string | null;
  instanceId: string | null;
  /**
   * A fill of this slot was sent and its terminal answer is not known yet (the result is pending): show "result pending"
   * instead of "failed" or an empty slot. It clears when the answer is known; a fill left pending for more than 10 minutes is dropped.
   */
  pendingFill: boolean;
}

export interface EconomyWallet {
  currency: string;
  /** Decimal text: show it as it is and never do arithmetic on it as a number. */
  balance: string;
}

export interface EconomySeason {
  key: string;
  startsAt: string;
  endsAt: string;
  salesOpen: boolean;
}

export interface EconomyInventory {
  /** False: new spending is off; what is owned, the slots and the balances still show. */
  enabled: boolean;
  capacity: number;
  slots: EconomySlot[];
  /** Abilities waiting for a free slot, oldest first. */
  pending: Array<{ instanceId: string; item: string }>;
  wallets: EconomyWallet[];
  owned: Array<{ item: string; scope: string | null }>;
  season: EconomySeason | null;
  purchaseBan: boolean;
  serverTime: string;
  /** True for the copy kept on this device: for showing only, never for deciding what the player may do. */
  stale: boolean;
}

export type CatalogUnavailable =
  | 'platform_not_supported'
  | 'platform_link_mismatch'
  | 'registered_only'
  | 'purchase_banned'
  | 'already_owned'
  | 'no_season'
  | 'season_sales_closed'
  | 'not_sold_in_country'
  | 'price_unknown'
  | 'economy_disabled'
  | 'restore_unconfirmed'
  | 'module_disabled'
  | 'purchase_in_progress';

export interface CatalogPrice {
  currency: string;
  /** Show it with `currencyDecimals` decimals, never with the engine's or the browser's own currency table. */
  amountMinor: number;
  currencyDecimals: number;
  source: 'COUNTRY' | 'CURRENCY_BASE';
}

export interface CatalogProduct {
  key: string;
  name: string;
  seasonBound: boolean;
  contents: Array<{ item: string; name: string; kind: 'DURABLE' | 'INSTANCE'; qty: number }>;
  offerId: string | null;
  price: CatalogPrice | null;
  available: boolean;
  /** Why the product cannot be bought now (null when it can). A code this SDK does not know is passed on as it came. */
  unavailable: CatalogUnavailable | string | null;
}

export interface EconomyCatalog {
  products: CatalogProduct[];
  /** Every item, with its token price when tokens buy it. */
  items: Array<{ key: string; name: string; kind: string; price: { currency: string; amount: number } | null }>;
  serverTime: string;
}

export interface Purchase {
  id: string;
  requestId: string;
  steamOrderId: string;
  status: PurchaseStatus | string;
  product: string;
  name: string;
  currency: string;
  amountMinor: number;
  currencyDecimals: number;
  createdAt: string;
  /** Why an ordinary failure failed; null otherwise. */
  failure: string | null;
  /** NOT_COMPLETED only: the order was not completed, show the player this support link. */
  supportUrl: string | null;
  granted: Array<{ item: string; scope: string | null; instanceIds: string[] }> | null;
}

export interface SlotFillResult {
  slot: EconomySlot;
  wallet: EconomyWallet | null;
  instanceId: string;
  /** True: this slot version was filled before; nothing was charged now. */
  replayed: boolean;
}

type Raw = Record<string, unknown>;
const text = (value: unknown): string => (typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value));
const textOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);
const num = (value: unknown): number => (typeof value === 'number' ? value : 0);
const list = (value: unknown): Raw[] => (Array.isArray(value) ? (value.filter((v) => v && typeof v === 'object') as Raw[]) : []);

function slotOf(raw: Raw): EconomySlot {
  return {
    index: num(raw.index),
    emptyVersion: text(raw.emptyVersion),
    state: text(raw.state) as SlotState,
    fillable: raw.fillable === true,
    item: textOrNull(raw.item),
    instanceId: textOrNull(raw.instanceId),
    pendingFill: false,
  };
}

function walletOf(raw: Raw): EconomyWallet {
  return { currency: text(raw.currency), balance: text(raw.balance) };
}

export function inventoryOf(raw: Raw, stale: boolean, pendingSlots: ReadonlySet<number> = new Set()): EconomyInventory {
  const season = raw.season && typeof raw.season === 'object' ? (raw.season as Raw) : null;
  return {
    enabled: raw.enabled === true,
    capacity: num(raw.capacity),
    slots: list(raw.slots).map((s) => ({ ...slotOf(s), pendingFill: pendingSlots.has(num(s.index)) })),
    pending: list(raw.pending).map((p) => ({ instanceId: text(p.instanceId), item: text(p.item) })),
    wallets: list(raw.wallets).map(walletOf),
    owned: list(raw.owned).map((o) => ({ item: text(o.item), scope: textOrNull(o.scope) })),
    season: season ? { key: text(season.key), startsAt: text(season.startsAt), endsAt: text(season.endsAt), salesOpen: season.salesOpen === true } : null,
    purchaseBan: raw.purchaseBan === true,
    serverTime: text(raw.serverTime),
    stale,
  };
}

export function purchaseOf(raw: Raw): Purchase {
  const granted = Array.isArray(raw.granted)
    ? list(raw.granted).map((g) => ({ item: text(g.item), scope: textOrNull(g.scope), instanceIds: Array.isArray(g.instanceIds) ? g.instanceIds.map(text) : [] }))
    : null;
  return {
    id: text(raw.id),
    requestId: text(raw.requestId),
    steamOrderId: text(raw.steamOrderId),
    status: text(raw.status),
    product: text(raw.product),
    name: text(raw.name),
    currency: text(raw.currency),
    amountMinor: num(raw.amountMinor),
    currencyDecimals: num(raw.currencyDecimals),
    createdAt: text(raw.createdAt),
    failure: textOrNull(raw.failure),
    supportUrl: textOrNull(raw.supportUrl),
    granted,
  };
}

function catalogOf(raw: Raw): EconomyCatalog {
  return {
    products: list(raw.products).map((p) => {
      const price = p.price && typeof p.price === 'object' ? (p.price as Raw) : null;
      return {
        key: text(p.key),
        name: text(p.name),
        seasonBound: p.seasonBound === true,
        contents: list(p.contents).map((c) => ({ item: text(c.item), name: text(c.name), kind: text(c.kind) as 'DURABLE' | 'INSTANCE', qty: num(c.qty) })),
        offerId: textOrNull(p.offerId),
        price: price
          ? { currency: text(price.currency), amountMinor: num(price.amountMinor), currencyDecimals: num(price.currencyDecimals), source: text(price.source) as CatalogPrice['source'] }
          : null,
        available: p.available === true,
        unavailable: textOrNull(p.unavailable),
      };
    }),
    items: list(raw.items).map((i) => {
      const price = i.price && typeof i.price === 'object' ? (i.price as Raw) : null;
      return { key: text(i.key), name: text(i.name), kind: text(i.kind), price: price ? { currency: text(price.currency), amount: num(price.amount) } : null };
    }),
    serverTime: text(raw.serverTime),
  };
}

/** A request in flight (see Economy.begin). */
interface Flight {
  seq: number;
  at: number;
  overlapped: boolean;
  /** A write (a slot fill) succeeded while this request was in flight: a read's answer may predate it. */
  wrote?: boolean;
}

/** How a request ended against the requests in flight beside it. */
interface Verdict {
  /** Another request was in flight at any time while this one was. */
  overlapped: boolean;
  /** A write succeeded while this request was in flight, or the shared list cannot vouch for it (see Economy.finish). */
  wrote: boolean;
}

/** A request whose end was never recorded (its tab closed) stops counting as in flight after this long. */
const FLIGHT_LIFETIME_MS = 120_000;

/**
 * A slot fill whose terminal answer is not known: written to the shared store before its first send, removed on the terminal
 * answer. Its request is sent again, unchanged, until then (the server answers the stored result when it processed the first
 * one, and performs the fill now when the first never arrived).
 */
interface PendingFill {
  index: number;
  itemKey: string;
  emptyVersion: string;
  requestId: string;
  /** Device clock, ms: a record older than the age limit is dropped instead of sent. */
  createdAt: number;
}

/** A pending fill older than this is dropped, not sent again: the inventory is read for the server's truth. */
export const PENDING_FILL_MAX_AGE_MS = 10 * 60_000;

/** Sends of one fill (the first and the repeats) before the repeating stops; the fill stays pending for the next call. */
const FILL_SEND_ATTEMPTS = 6;
/** The wait before the first repeat; it doubles with each, up to the cap. */
const FILL_RETRY_BASE_MS = 250;
const FILL_RETRY_CAP_MS = 8_000;

interface Kept {
  inventory: Raw;
  /** When the server answered (its time). */
  at: string;
  /** The request number (see Economy.begin) of the newest answer the copy holds; an older answer never replaces it. */
  seq?: number;
  /** A fill answered after a newer answer left the copy without its slot or unsure of its balance: the next read of the inventory clears it. */
  resync?: boolean;
}

/**
 * The player's economy in this app and environment: the inventory (slots, waiting abilities, wallets, what
 * they own, the season), the catalog, the purchases and the token fill of a slot. A web game cannot start a
 * real-money purchase: that needs a platform session (Steam) a browser cannot prove.
 */
export class Economy {
  private readonly listeners = new Set<(inventory: EconomyInventory) => void>();
  /** The fills of this instance that have not ended, by player and slot: a second fill of the slot joins or waits for it. */
  private readonly fills = new Map<string, { itemKey: string; promise: Promise<SlotFillResult> }>();

  constructor(
    private readonly clientId: string,
    private readonly store: KrtuStore,
    private readonly api: Api,
    private readonly subject: () => string | null,
    private readonly pendingMaxAgeMs: number = PENDING_FILL_MAX_AGE_MS,
  ) {}

  private key(subject: string): string {
    return `krtu:${this.clientId}:economy:${subject}`;
  }

  private flightsKey(subject: string): string {
    return `${this.key(subject)}:flights`;
  }

  private pendingKey(subject: string): string {
    return `${this.key(subject)}:pending`;
  }

  private async storedPending(owner: string): Promise<PendingFill[]> {
    return (await this.store.get<PendingFill[]>(this.pendingKey(owner))) ?? [];
  }

  /** A record is sendable while it is younger than the age limit; one made in the future (the device clock was set back) is expired. */
  private young(fill: PendingFill): boolean {
    if (typeof fill.createdAt !== 'number') return false;
    const age = Date.now() - fill.createdAt;
    return age >= 0 && age < this.pendingMaxAgeMs;
  }

  /** The pending fills that may still be sent again (younger than the age limit). */
  private async pendingOf(owner: string): Promise<PendingFill[]> {
    return (await this.storedPending(owner)).filter((p) => this.young(p));
  }

  private async pendingSlots(owner: string): Promise<Set<number>> {
    return new Set((await this.pendingOf(owner)).map((p) => p.index));
  }

  private async writePending(owner: string, rest: PendingFill[]): Promise<void> {
    if (rest.length) await this.store.set(this.pendingKey(owner), rest);
    else await this.store.delete(this.pendingKey(owner));
  }

  /** Removes the fill `requestId`; `tellIt`: the copy is told again without the slot's pending mark (a fill that ended with a result was told with it). */
  private async dropPending(owner: string, requestId: string, tellIt: boolean): Promise<void> {
    await withLock(`${this.key(owner)}:lock`, async () => {
      await this.writePending(owner, (await this.storedPending(owner)).filter((p) => p.requestId !== requestId));
    });
    if (tellIt) await this.announce(owner);
  }

  /**
   * Removes the pending fills older than the age limit: the server's truth is read instead. The copy is marked to be read
   * again, so a fill never builds on a view from before a commit the dropped fill may have made.
   */
  private async dropExpired(owner: string): Promise<void> {
    const dropped = await withLock(`${this.key(owner)}:lock`, async () => {
      const all = await this.storedPending(owner);
      const live = all.filter((p) => this.young(p));
      if (live.length === all.length) return false;
      await this.writePending(owner, live);
      const kept = await this.store.get<Kept>(this.key(owner));
      if (kept) await this.store.set(this.key(owner), { ...kept, resync: true } satisfies Kept);
      return true;
    });
    if (dropped) await this.announce(owner);
  }

  /** Tells the listeners the kept copy again, with the slots whose fill is pending as they are now. */
  private async announce(owner: string): Promise<void> {
    const kept = await this.store.get<Kept>(this.key(owner));
    if (kept) this.tell(owner, inventoryOf(kept.inventory, kept.resync === true, await this.pendingSlots(owner)));
  }

  private player(): string {
    const subject = this.subject();
    if (!subject) throw new KrtuworksError('signed_out', 'No player is signed in.');
    return subject;
  }

  /** Called with the inventory each time a server answer replaced the copy kept on this device. */
  onChanged(listener: (inventory: EconomyInventory) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * The next request number of `owner`'s inventory reads and fills on this device (every tab and every SDK instance
   * sharing the store): taken when the request is sent, so answers are ordered by when their requests started, not by
   * when they came back. The request is also entered in the shared list of requests in flight: two that overlap may
   * have been committed by the server in either order (see `finish`).
   */
  private async begin(owner: string): Promise<number> {
    return withLock(`${this.key(owner)}:lock`, async () => {
      const next = ((await this.store.get<number>(`${this.key(owner)}:seq`)) ?? 0) + 1;
      await this.store.set(`${this.key(owner)}:seq`, next);
      const now = Date.now();
      const others = ((await this.store.get<Flight[]>(this.flightsKey(owner))) ?? []).filter((f) => now - f.at < FLIGHT_LIFETIME_MS);
      await this.store.set(this.flightsKey(owner), [...others.map((f) => ({ ...f, overlapped: true })), { seq: next, at: now, overlapped: others.length > 0 }]);
      return next;
    });
  }

  /**
   * Takes request `seq` out of the requests in flight. A successful write (`succeeded`) marks every request still in flight as
   * having had a write finish during it. A request whose entry is gone (a process without Web Locks overwrote the shared list,
   * or the entry outlived FLIGHT_LIFETIME_MS) is treated as overlapped and written over: the list cannot vouch for it.
   */
  private finish(owner: string, seq: number, succeeded = false): Promise<Verdict> {
    return withLock(`${this.key(owner)}:lock`, () => this.leave(owner, seq, succeeded));
  }

  /** `finish` for a caller that holds the owner's lock already. */
  private async leave(owner: string, seq: number, succeeded: boolean): Promise<Verdict> {
    const flights = (await this.store.get<Flight[]>(this.flightsKey(owner))) ?? [];
    const mine = flights.find((f) => f.seq === seq);
    const rest = flights.filter((f) => f.seq !== seq).map((f) => (succeeded ? { ...f, wrote: true } : f));
    if (rest.length) await this.store.set(this.flightsKey(owner), rest);
    else await this.store.delete(this.flightsKey(owner));
    return mine ? { overlapped: mine.overlapped, wrote: mine.wrote === true } : { overlapped: true, wrote: true };
  }

  /**
   * Writes what `build` makes of the kept copy, under the copy's lock, when the answer of request `seq` is newer than
   * the one the copy holds; returns the inventory the copy holds afterwards and whether this answer was taken.
   */
  private async keepIfNewer(owner: string, seq: number, build: (kept: Raw | null) => Raw | null, options: { carryResync?: boolean; unsure?: boolean; ended?: string } = {}): Promise<{ inventory: EconomyInventory | null; taken: boolean }> {
    const outcome = await withLock(`${this.key(owner)}:lock`, () => this.keepLocked(owner, seq, build, options.carryResync === true));
    return await this.told(owner, outcome, options.unsure === true, options.ended);
  }

  /** `keepIfNewer` for a caller that holds the owner's lock already. */
  private async keepLocked(owner: string, seq: number, build: (kept: Raw | null) => Raw | null, carryResync: boolean): Promise<{ raw: Raw | null; taken: boolean }> {
    const kept = await this.store.get<Kept>(this.key(owner));
    if (kept && (kept.seq ?? 0) >= seq) return { raw: kept.inventory, taken: false };
    const raw = build(kept?.inventory ?? null);
    if (!raw) return { raw: null, taken: false };
    await this.store.set(this.key(owner), { inventory: raw, at: text(raw.serverTime), seq, ...(carryResync && kept?.resync ? { resync: true } : {}) } satisfies Kept);
    return { raw, taken: true };
  }

  private async told(owner: string, outcome: { raw: Raw | null; taken: boolean }, unsure: boolean, ended?: string): Promise<{ inventory: EconomyInventory | null; taken: boolean }> {
    // `ended`: the fill whose result this answer is, still stored for a moment, is not pending any more.
    const pending = new Set((await this.pendingOf(owner)).filter((p) => p.requestId !== ended).map((p) => p.index));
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
    const current = await this.store.get<Kept>(this.key(owner));
    if (current) await this.store.set(this.key(owner), { ...current, resync: true } satisfies Kept);
    return inventoryOf(current ? current.inventory : raw, true, await this.pendingSlots(owner));
  }

  /**
   * Ends read `seq` with its answer: whether a write finished during the read and what is done with the answer are decided in
   * one section of the owner's lock, so a fill that finishes in between can never mark this read too late.
   */
  private async answered(owner: string, seq: number, raw: Raw): Promise<EconomyInventory> {
    const outcome = await withLock(`${this.key(owner)}:lock`, async () => {
      const { wrote } = await this.leave(owner, seq, false);
      const unknown = wrote || (await this.pendingOf(owner)).length > 0;
      return unknown ? { aside: await this.setAsideLocked(owner, raw) } : { kept: await this.keepLocked(owner, seq, () => raw, false) };
    });
    if (outcome.aside) return outcome.aside;
    return (await this.told(owner, outcome.kept, false)).inventory ?? inventoryOf(raw, false, await this.pendingSlots(owner));
  }

  private async markResync(owner: string): Promise<void> {
    await withLock(`${this.key(owner)}:lock`, async () => {
      const kept = await this.store.get<Kept>(this.key(owner));
      if (kept) await this.store.set(this.key(owner), { ...kept, resync: true } satisfies Kept);
    });
  }

  private async keepFilledSlot(owner: string, result: SlotFillResult, emptyVersion: string): Promise<void> {
    const outcome = await withLock(`${this.key(owner)}:lock`, async () => {
      const kept = await this.store.get<Kept>(this.key(owner));
      if (!kept) return null;
      const slots = list(kept.inventory.slots);
      const same = slots.some((s) => s.index === result.slot.index && s.state === 'EMPTY' && text(s.emptyVersion) === emptyVersion);
      const inventory = same ? { ...kept.inventory, slots: slots.map((s) => (s.index === result.slot.index ? { ...result.slot } : s)) } : kept.inventory;
      await this.store.set(this.key(owner), { ...kept, inventory, resync: true } satisfies Kept);
      return same ? inventory : null;
    });
    if (outcome) this.tell(owner, inventoryOf(outcome, true, await this.pendingSlots(owner)));
  }

  private tell(owner: string, fresh: EconomyInventory): void {
    // The answer is the owner's: another player who signed in meanwhile hears nothing of it.
    if (this.subject() === owner) {
      for (const listener of this.listeners) {
        try {
          listener(fresh);
        } catch {
          // the app's listener
        }
      }
    }
  }

  /**
   * `GET /v1/me/economy`: the server's inventory, kept on this device for offline showing. An answer whose request
   * started before the copy's newest answer (a read or a fill) replaces nothing: the newer copy comes back instead. So does
   * an answer to a read during which a fill succeeded: it may predate the fill, and the copy is marked to be read again.
   */
  async inventory(): Promise<EconomyInventory> {
    const owner = this.player();
    await this.dropExpired(owner);
    for (const fill of await this.pendingOf(owner)) this.resume(owner, fill);
    const seq = await this.begin(owner);
    let answer;
    try {
      answer = await this.api.player('/v1/me/economy', { owner });
    } catch (err) {
      await this.finish(owner, seq);
      throw err;
    }
    return this.answered(owner, seq, (answer.json ?? {}) as Raw);
  }

  /** The copy of the inventory kept on this device (`stale: true`), or null when there is none for this player. */
  async keptInventory(): Promise<EconomyInventory | null> {
    const subject = this.subject();
    if (!subject) return null;
    const kept = await this.store.get<Kept>(this.key(subject));
    return kept && this.subject() === subject ? inventoryOf(kept.inventory, true, await this.pendingSlots(subject)) : null;
  }

  /** `GET /v1/me/economy/catalog`: every product with its contents; a browser session has no offer (`platform_not_supported`). */
  async catalog(): Promise<EconomyCatalog> {
    const answer = await this.api.player('/v1/me/economy/catalog', { owner: this.player() });
    return catalogOf((answer.json ?? {}) as Raw);
  }

  /** One purchase of the player (the server does not ask Steam for it). */
  async purchase(id: string): Promise<Purchase> {
    const answer = await this.api.player(`/v1/me/economy/purchases/${encodeURIComponent(id)}`, { owner: this.player() });
    return purchaseOf(((answer.json ?? {}) as Raw).purchase as Raw);
  }

  /** The player's purchases, newest first (`limit` 1-50, 20 by default). */
  async purchases(options: { limit?: number } = {}): Promise<Purchase[]> {
    const answer = await this.api.player('/v1/me/economy/purchases', { owner: this.player(), query: { limit: options.limit } });
    return list(((answer.json ?? {}) as Raw).purchases).map(purchaseOf);
  }

  /**
   * Buys an ability with tokens into the empty slot `index` (the number the player sees), for the slot version
   * the last inventory read showed (it is read first when this player has none kept). A slot version is filled
   * once: a repeat of a fill whose answer was lost is answered `replayed` and charged nothing. `slot_version_stale`
   * means the slot changed since it was read: the inventory is read again (and `onChanged` called) before the error
   * reaches the game, so the game shows the slot as it is now.
   */
  async fillSlot(index: number, itemKey: string): Promise<SlotFillResult> {
    const owner = this.player();
    const id = `${owner}:${index}`;
    for (let running = this.fills.get(id); running; running = this.fills.get(id)) {
      if (running.itemKey === itemKey) return running.promise;
      await running.promise.catch(() => undefined);
    }
    return this.track(id, itemKey, this.fillOnce(owner, index, itemKey));
  }

  /** Keeps `promise` as the fill running for `id` until it ends; nobody awaiting it is not an unhandled failure. */
  private track(id: string, itemKey: string, promise: Promise<SlotFillResult>): Promise<SlotFillResult> {
    const entry = { itemKey, promise: promise.finally(() => {
      if (this.fills.get(id) === entry) this.fills.delete(id);
    }) };
    this.fills.set(id, entry);
    entry.promise.catch(() => undefined);
    return entry.promise;
  }

  /** Sends a fill that was left pending again in the background (its answer is for whoever joins it). */
  private resume(owner: string, fill: PendingFill): void {
    const id = `${owner}:${fill.index}`;
    if (!this.fills.has(id)) void this.track(id, fill.itemKey, this.send(owner, fill, true));
  }

  /**
   * One step under the store lock: the slot's live pending record (of this instance or of any sharing the store), or else, with
   * the inventory copy read, the new fill chosen from it and written as the slot's only record. The choice and the claim are one
   * step, so two instances never choose for the same slot from the same snapshot. `read`: the copy must be read first (none kept,
   * or one marked to be read again and not yet tried).
   */
  private async claim(
    owner: string,
    index: number,
    itemKey: string,
    readTried: boolean,
  ): Promise<{ pending: PendingFill } | { fill: PendingFill } | { read: boolean }> {
    return withLock(`${this.key(owner)}:lock`, async () => {
      const all = await this.storedPending(owner);
      const pending = all.find((p) => p.index === index && this.young(p));
      if (pending) return { pending };
      const held = await this.store.get<Kept>(this.key(owner));
      if (!held) return { read: false };
      if (held.resync && !readTried) return { read: true };
      const slot = list(held.inventory.slots).find((s) => s.index === index);
      if (!slot) throw new TypeError(`fillSlot: the inventory has no slot ${index}`);
      const fill: PendingFill = { index, itemKey, emptyVersion: text(slot.emptyVersion), requestId: uuidV7(), createdAt: Date.now() };
      await this.store.set(this.pendingKey(owner), [...all.filter((p) => p.index !== index), fill]);
      return { fill };
    });
  }

  private async fillOnce(owner: string, index: number, itemKey: string): Promise<SlotFillResult> {
    let readTried = false;
    for (;;) {
      await this.dropExpired(owner);
      const step = await this.claim(owner, index, itemKey, readTried);
      if ('fill' in step) return this.send(owner, step.fill, false);
      if ('pending' in step) {
        // The earlier fill of this slot has no known end yet: it is sent again as it was, never as a new request.
        const pending = step.pending;
        try {
          const result = await this.send(owner, pending, true);
          if (pending.itemKey === itemKey) return result;
        } catch (err) {
          if (pending.itemKey === itemKey || (await this.pendingOf(owner)).some((p) => p.requestId === pending.requestId)) throw err;
        }
        continue;
      }
      // No copy, or one a fill answered late left unsure: read it first (a read that fails leaves the copy as it is: a stale version is refused without a charge).
      await this.inventory().catch((err: unknown) => {
        if (!step.read) throw err;
      });
      readTried = true;
    }
  }

  /**
   * Sends `fill` until the server's terminal answer is known: a result, or a refusal (4xx). The fill is already in the shared
   * store (per player and slot; `claim` wrote it) BEFORE its first send, so a process that dies before any answer leaves it for the next start,
   * and removed on the terminal answer. A failure that may have reached the server sends the same request again after a wait,
   * up to FILL_SEND_ATTEMPTS sends; the server answers the stored result when it processed an earlier send (nothing is charged
   * twice) and performs the fill when none arrived. No read is taken as fresh until that answer is known. A player who signed
   * out meanwhile ends it: the fill is dropped. A fill past the age limit is not sent, whatever the send count: the age is checked
   * before every send. `resumed`: the fill was found in the store, not made by this call.
   */
  private async send(owner: string, fill: PendingFill, resumed: boolean): Promise<SlotFillResult> {
    // The answer of an earlier send may have been lost: the copy is read again once the end is known.
    let uncertain = resumed;
    let last: unknown;
    for (let sent = 1; ; sent += 1) {
      if (this.subject() !== owner) {
        await this.dropPending(owner, fill.requestId, true);
        throw new KrtuworksError('signed_out', 'No player is signed in.');
      }
      if (!this.young(fill)) {
        // Too old to send (a long wait, a sleeping device, a clock set back): the server's truth is read instead.
        await this.dropExpired(owner);
        await this.dropPending(owner, fill.requestId, true);
        // One independent read, never a new send: a game that only listens to onChanged shows the server's state. A failed read keeps the copy marked stale.
        await this.inventory().catch(() => undefined);
        throw new KrtuworksError('fill_expired', 'The fill is too old to be sent again; the inventory is read for the current state.', 0, null, {}, last);
      }
      try {
        const result = await this.sendOnce(owner, fill);
        await this.dropPending(owner, fill.requestId, false);
        if (uncertain || (await this.store.get<Kept>(this.key(owner)))?.resync) void this.inventory().catch(() => undefined);
        return result;
      } catch (err) {
        last = err;
        if (!mayHaveReachedServer(err)) {
          await this.dropPending(owner, fill.requestId, true);
          if (uncertain || (err instanceof KrtuworksError && err.code === 'slot_version_stale')) await this.inventory().catch(() => undefined);
          throw err;
        }
        if (!uncertain) {
          uncertain = true;
          await this.markResync(owner);
          await this.announce(owner);
        }
        if (sent >= FILL_SEND_ATTEMPTS) throw err;
        await new Promise((resolve) => setTimeout(resolve, Math.min(FILL_RETRY_BASE_MS * 2 ** (sent - 1), FILL_RETRY_CAP_MS)));
      }
    }
  }

  /** One send of `fill` and what its answer does to the kept copy. */
  private async sendOnce(owner: string, fill: PendingFill): Promise<SlotFillResult> {
    const seq = await this.begin(owner);
    let answer;
    try {
      answer = await this.api.player(`/v1/me/economy/slots/${fill.index}/fill`, {
        owner,
        method: 'POST',
        json: { itemKey: fill.itemKey, emptyVersion: fill.emptyVersion, requestId: fill.requestId },
      });
    } catch (err) {
      // A fill that may have reached the server counts as a write: reads in flight may predate it.
      await this.finish(owner, seq, mayHaveReachedServer(err));
      throw err;
    }
    const { overlapped } = await this.finish(owner, seq, true);
    const raw = (answer.json ?? {}) as Raw;
    const result: SlotFillResult = {
      slot: slotOf((raw.slot ?? {}) as Raw),
      wallet: raw.wallet && typeof raw.wallet === 'object' ? walletOf(raw.wallet as Raw) : null,
      instanceId: text(raw.instanceId),
      replayed: raw.replayed === true,
    };
    const { taken } = await this.keepIfNewer(owner, seq, (current) => (current ? patched(current, result) : null), { carryResync: true, unsure: overlapped, ended: fill.requestId });
    if (!taken) {
      // An answer newer than this fill is in the copy already. The slot this fill filled is written into it (only while the
      // copy still shows that slot empty at the version the fill named); the balance cannot be told (the server's commit order
      // is not the answer order), so the copy is marked for a new read, which is tried now and again before the next fill.
      await this.keepFilledSlot(owner, result, fill.emptyVersion);
    } else if (overlapped) {
      // Another request of this device was in flight with this one: the server may have committed them in the other order, so this
      // answer's balance can be the older one. The copy is marked and read again (the answer order cannot tell).
      await this.markResync(owner);
    }
    return result;
  }
}

/**
 * Whether a failed fill may have been committed by the server: anything but a refusal that was answered (4xx) or
 * a failure before the request was sent. A cut or missing answer, a timeout and a 5xx leave it unknown.
 */
function mayHaveReachedServer(err: unknown): boolean {
  if (!(err instanceof KrtuworksError)) return true;
  if (err.authLayer || err.code === 'signed_out') return false;
  if (err.code === 'network_error') return true;
  return !(err.status >= 400 && err.status < 500);
}

/** The kept inventory with a fill's answer written in (the slot, the wallet it charged), built from the copy as it is now. */
function patched(current: Raw, result: SlotFillResult): Raw {
  const inventory = { ...current };
  inventory.slots = list(inventory.slots).map((s) => (s.index === result.slot.index ? { ...result.slot } : s));
  if (result.wallet) {
    const wallet = result.wallet;
    const wallets = list(inventory.wallets);
    inventory.wallets = wallets.some((w) => w.currency === wallet.currency)
      ? wallets.map((w) => (w.currency === wallet.currency ? { ...wallet } : w))
      : [...wallets, { ...wallet }];
  }
  return inventory;
}
