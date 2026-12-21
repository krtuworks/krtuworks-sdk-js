/** A purchase's status, as the server names it. A value this SDK does not know is passed on as it came. */
export const PURCHASE_STATUSES = [
  'STARTING',
  'AWAITING_STORE',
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

/** The group a slot belongs to when an app has only the one bank every app had before slot groups. */
export const DEFAULT_SLOT_GROUP = 'default';

export interface EconomySlot {
  /** The slot group the slot is in: a slot is named by its group and its number. */
  group: string;
  /** The number the player sees (1-64) inside its group. */
  index: number;
  /** Grows each time the slot is emptied; a fill names the version it read. Decimal text. */
  emptyVersion: string;
  /** IN_MATCH: held by a match that is being settled; CLOSED: past the capacity and emptied. */
  state: SlotState;
  /** Currency can fill it now. */
  fillable: boolean;
  item: string | null;
  instanceId: string | null;
  /**
   * A fill of this slot was sent and its terminal answer is not known yet (the result is pending): show "result pending"
   * instead of "failed" or an empty slot. It clears when the answer is known; a fill left pending for more than 10 minutes is dropped.
   */
  pendingFill: boolean;
}

/** One slot group of the player: its capacity and every slot of it. */
export interface EconomySlotGroup {
  key: string;
  name: string;
  capacity: number;
  slots: EconomySlot[];
}

export interface EconomyWallet {
  currency: string;
  /** Decimal text: show it as it is and never do arithmetic on it as a number. It may be negative (a debt, e.g. after a refund of a purchase that granted currency). */
  balance: string;
}

/** How many of one consumable item the player holds. */
export interface ItemStack {
  item: string;
  count: number;
}

export interface EconomySeason {
  key: string;
  /** The season's name in the SDK's language (the English one where there is no translation). */
  name: string;
  /** An opaque key the game maps to its look, or null. */
  theme: string | null;
  startsAt: string;
  endsAt: string;
  salesOpen: boolean;
}

export interface EconomyInventory {
  /** False: new spending is off; what is owned, the slots and the balances still show. */
  enabled: boolean;
  /** The capacity of the `default` slot group. */
  capacity: number;
  /** The slots of the `default` slot group; `slotGroups` has every group's. */
  slots: EconomySlot[];
  /** Every slot group of the app with the player's slots in it. */
  slotGroups: EconomySlotGroup[];
  /** Slot items waiting for a free slot, oldest first. */
  pending: Array<{ instanceId: string; item: string }>;
  wallets: EconomyWallet[];
  /** The consumable items held in counts (an app without slots); only items with a count above zero. */
  stacks: ItemStack[];
  owned: Array<{ item: string; scope: string | null }>;
  /** The main track's running season: what `seasons.main` holds. */
  season: EconomySeason | null;
  /** The running season of every season track (null between two seasons of a track). `main` is always there. */
  seasons: Record<string, EconomySeason | null>;
  /** The key of the running season of every track, null between two seasons. */
  currentSeasons: Record<string, string | null>;
  purchaseBan: boolean;
  serverTime: string;
  /** True for the copy kept on this device: for showing only, never for deciding what the player may do. */
  stale: boolean;
}

export type CatalogUnavailable =
  | 'platform_not_supported'
  | 'platform_link_mismatch'
  | 'store_not_configured'
  | 'store_sku_missing'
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

/** A mobile store a purchase goes through: the ones this version knows, and any other the server names (kept as it came). */
export type StoreName = 'APP_STORE' | 'GOOGLE_PLAY' | (string & {});

/** The store side of a mobile purchase: the product the store sells and the token the order carries in the store's own purchase. */
export interface PurchaseStore {
  store: StoreName;
  productId: string;
  accountToken: string;
}

/** A second sale of the same product by another store: what the server does about it. */
export interface PurchaseDuplicate {
  action: 'REQUEST_REFUND' | 'WAITING' | 'REFUNDING' | 'DECLINED' | string;
  transactionId: string | null;
}

export interface CatalogPrice {
  currency: string;
  /** Show it with `currencyDecimals` decimals, never with the engine's or the browser's own currency table. */
  amountMinor: number;
  currencyDecimals: number;
  source: 'COUNTRY' | 'CURRENCY_BASE';
}

/** The states a subscription product can be in, as the server names them. */
export const SUBSCRIPTION_STATES = ['ACTIVE', 'CANCELED', 'TRIAL_NO_ACCESS', 'GRACE', 'BILLING_RETRY', 'EXPIRED'] as const;

export interface CatalogSubscription {
  /**
   * ACTIVE and CANCELED have access (a cancelled one until the period's end); TRIAL_NO_ACCESS is a store free trial whose product
   * gives nothing during the trial (no access, `accessUntil` null; the store may still renew it into a paid period); GRACE and
   * BILLING_RETRY have none; EXPIRED is over.
   */
  state: (typeof SUBSCRIPTION_STATES)[number];
  /** The end of the paid period in force while there is access, else null. */
  accessUntil: string | null;
  autoRenew: boolean;
}

export interface CatalogProduct {
  key: string;
  name: string;
  /** What the store sells it as: a DLC is a one-time permanent purchase, a subscription gives its contents again every period. */
  type: 'CONSUMABLE' | 'NON_CONSUMABLE' | 'DLC' | 'SUBSCRIPTION';
  /** A subscription's billing period (`P1M`, `P1Y`, ...); null on any other product. */
  period: string | null;
  /** A subscription product: the player's subscription to it, null when they never had one; null on any other product. */
  subscription: CatalogSubscription | null;
  seasonBound: boolean;
  /** The season track a season-bound product sells on (`main` unless the studio put it on another); null when it is not season-bound. */
  seasonTrack: string | null;
  /** An item line names `item`; a currency line (`kind` `CURRENCY`) has an empty `item` and names `currency` and `amount` instead. */
  /** An item line's `ifOwned` is what the player gets instead of the item when they already hold it for good; `insteadOf` of a purchase's currency line names the item it replaced. */
  contents: Array<{ item: string; name: string; kind: 'DURABLE' | 'INSTANCE' | 'CURRENCY'; qty: number; currency: string | null; amount: number | null; ifOwned: { currency: string; amount: number; name: string } | null }>;
  offerId: string | null;
  price: CatalogPrice | null;
  /** `STORE`: a mobile store sets the price (`price` is null); null for every other. */
  priceSource: string | null;
  /** The product in the mobile store; null where no store sells it. */
  store: { productId: string } | null;
  available: boolean;
  /** Why the product cannot be bought now (null when it can). A code this SDK does not know is passed on as it came. */
  unavailable: CatalogUnavailable | string | null;
}

export interface EconomyCatalog {
  products: CatalogProduct[];
  /** Every item, with its price in currency when currency buys it. */
  items: Array<{ key: string; name: string; kind: string; price: { currency: string; amount: number } | null }>;
  serverTime: string;
}

export interface Purchase {
  id: string;
  requestId: string;
  /** Null for a mobile store order. */
  steamOrderId: string | null;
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
  /** A mobile order: the store and its product; null for every other. */
  store: PurchaseStore | null;
  /** Only when the product was sold twice; null otherwise. */
  duplicate: PurchaseDuplicate | null;
  /** What the purchase gave: an item entry names `item` (with `qty` when the server says how many); a currency entry has an empty `item` and names `currency` and `amount`. */
  granted: Array<{ item: string; scope: string | null; instanceIds: string[]; qty: number | null; currency: string | null; amount: number | null; insteadOf: string | null }> | null;
}

export interface SlotFillResult {
  slot: EconomySlot;
  wallet: EconomyWallet | null;
  instanceId: string;
  /** True: this slot version was filled before; nothing was charged now. */
  replayed: boolean;
}

/** What `buyItem` answers: the item bought, the wallet that paid and the count held afterwards. */
export interface ItemBuyResult {
  item: string;
  qty: number;
  wallet: EconomyWallet | null;
  /** How many of the item the player holds now. */
  count: number;
  /** True: this request id was bought before; nothing was charged now. */
  replayed: boolean;
}

/** What `consume` answers: how many were used up and the count left. */
export interface ItemConsumeResult {
  item: string;
  consumed: number;
  count: number;
  /** True: this request id consumed before; nothing was taken now. */
  replayed: boolean;
}

export type Raw = Record<string, unknown>;

/** A request in flight (see EconomyKept.begin). */
export interface Flight {
  seq: number;
  at: number;
  overlapped: boolean;
  /** A write (a slot fill) succeeded while this request was in flight: a read's answer may predate it. */
  wrote?: boolean;
}

/** How a request ended against the requests in flight beside it. */
export interface Verdict {
  /** Another request was in flight at any time while this one was. */
  overlapped: boolean;
  /** A write succeeded while this request was in flight, or the shared list cannot vouch for it (see EconomyKept.finish). */
  wrote: boolean;
}

/** A request whose end was never recorded (its tab closed) stops counting as in flight after this long. */
export const FLIGHT_LIFETIME_MS = 120_000;

/**
 * A slot fill whose terminal answer is not known: written to the shared store before its first send, removed on the terminal
 * answer. Its request is sent again, unchanged, until then (the server answers the stored result when it processed the first
 * one, and performs the fill now when the first never arrived).
 */
export interface PendingFill {
  /** The slot group; a record written before slot groups has none and means `default`. */
  group?: string;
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
export const FILL_SEND_ATTEMPTS = 6;
/** The wait before the first repeat; it doubles with each, up to the cap. */
export const FILL_RETRY_BASE_MS = 250;
export const FILL_RETRY_CAP_MS = 8_000;
/** Sends of one buy or use (the first and the repeats) before the repeating stops. */
export const TRADE_SEND_ATTEMPTS = 4;

export interface Kept {
  inventory: Raw;
  /** When the server answered (its time). */
  at: string;
  /** The request number (see EconomyKept.begin) of the newest answer the copy holds; an older answer never replaces it. */
  seq?: number;
  /** A fill answered after a newer answer left the copy without its slot or unsure of its balance: the next read of the inventory clears it. */
  resync?: boolean;
  /**
   * The season names of every language an answer was read in, each with the request number it came from: the copy's money
   * comes from the newest answer only, its names from the newest answer of the language asked. Absent in a copy written before names were kept per language.
   */
  names?: Record<string, { seq: number; seasons: SeasonNames }>;
}

/** A season's name by track, with the key of the season it names. */
export type SeasonNames = Record<string, { key: string; name: string }>;
