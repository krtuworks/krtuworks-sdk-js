import type { Api } from './api.js';
import type { KrtuStore } from './store.js';
import { readCatalog } from './economy/catalog.js';
import { PENDING_FILL_MAX_AGE_MS, DEFAULT_SLOT_GROUP, type EconomyCatalog, type EconomyInventory, type ItemBuyResult, type ItemConsumeResult, type Purchase, type SlotFillResult } from './economy/model.js';
import { OrderedOrders, type OrderedChange, type OrderedChoice, type OrderedOrder, type RefundPageEvent } from './economy/ordered.js';
import { ItemTrades, readPurchase, readPurchases } from './economy/purchases.js';
import { SlotFills } from './economy/slots.js';
import { EconomyKept } from './economy/store.js';

export * from './economy/model.js';
export { inventoryOf, slotKey } from './economy/parse.js';
export { purchaseOf } from './economy/purchases.js';
export * from './economy/ordered.js';

/**
 * The player's economy in this app and environment: the inventory (slots, waiting slot items, wallets, what
 * they own, the season), the catalog, the purchases and the currency fill of a slot. A web game cannot start a
 * real-money purchase: that needs a platform session (Steam) a browser cannot prove.
 */
export class Economy {
  private readonly kept: EconomyKept;
  private readonly slots: SlotFills;
  private readonly trades: ItemTrades;
  private readonly ordered: OrderedOrders;

  constructor(
    clientId: string,
    store: KrtuStore,
    private readonly api: Api,
    subject: () => string | null,
    pendingMaxAgeMs: number = PENDING_FILL_MAX_AGE_MS,
    locale: string | null = null,
  ) {
    this.kept = new EconomyKept({ clientId, store, api, subject, pendingMaxAgeMs, locale });
    const inventory = () => this.inventory();
    this.slots = new SlotFills({ api, kept: this.kept, subject, inventory });
    this.trades = new ItemTrades({ api, kept: this.kept, subject, inventory });
    this.ordered = new OrderedOrders(api, subject);
  }

  /** The account is gone: the inventory copy and what is kept beside it go. */
  delete(owner: string): Promise<void> {
    return this.kept.delete(owner);
  }

  /** Called with the inventory each time a server answer replaced the copy kept on this device. */
  onChanged(listener: (inventory: EconomyInventory) => void): () => void {
    return this.kept.onChanged(listener);
  }

  /**
   * `GET /v1/me/economy`: the server's inventory, kept on this device for offline showing. An answer whose request
   * started before the copy's newest answer (a read or a fill) replaces nothing: the newer copy comes back instead. So does
   * an answer to a read during which a fill succeeded: it may predate the fill, and the copy is marked to be read again.
   */
  async inventory(): Promise<EconomyInventory> {
    const owner = this.kept.player();
    await this.kept.dropExpired(owner);
    for (const fill of await this.kept.pendingOf(owner)) this.slots.resume(owner, fill);
    return this.kept.read(owner);
  }

  /** The copy of the inventory kept on this device (`stale: true`), or null when there is none for this player. */
  async keptInventory(): Promise<EconomyInventory | null> {
    return this.kept.keptInventory();
  }

  /** `GET /v1/me/economy/catalog`: every product with its contents; a browser session has no offer (`platform_not_supported`). */
  async catalog(): Promise<EconomyCatalog> {
    return readCatalog(this.api, this.kept.player());
  }

  /** One purchase of the player (the server does not ask Steam for it). */
  async purchase(id: string): Promise<Purchase> {
    return readPurchase(this.api, this.kept.player(), id);
  }

  /** The player's purchases, newest first (`limit` 1-50, 20 by default). */
  async purchases(options: { limit?: number } = {}): Promise<Purchase[]> {
    return readPurchases(this.api, this.kept.player(), options);
  }

  /**
   * Buys a slot item with currency into the empty slot `index` (the number the player sees) of the slot group `group` (default `default`; a slot is
   * its group and its number, so slot 1 of two groups are two slots with their own pending fills), for the slot version
   * the last inventory read showed (it is read first when this player has none kept). A slot version is filled
   * once: a repeat of a fill whose answer was lost is answered `replayed` and charged nothing. `slot_version_stale`
   * means the slot changed since it was read: the inventory is read again (and `onChanged` called) before the error
   * reaches the game, so the game shows the slot as it is now.
   */
  async fillSlot(index: number, itemKey: string, group: string = DEFAULT_SLOT_GROUP): Promise<SlotFillResult> {
    return this.slots.fill(index, itemKey, group);
  }

  /**
   * `POST /v1/me/economy/items/{key}/buy`: the player pays the item's price in currency. `qty` (1 or more, default 1) is for a
   * consumable item; a permanent item is bought once (`already_owned`). The call gets one request id; when its answer is lost it is
   * sent again with the same id, so the server charges once and answers the stored result (`replayed`). The kept inventory is read
   * again afterwards, so `onChanged` shows the balance and the count as they are now.
   */
  async buyItem(itemKey: string, qty?: number): Promise<ItemBuyResult> {
    return this.trades.buy(itemKey, qty);
  }

  /**
   * `POST /v1/me/economy/items/{key}/consume`: the player uses up `qty` of a consumable item they hold. Sent again with the same
   * request id when its answer is lost, like `buyItem`; the kept inventory is read again afterwards.
   */
  async consume(itemKey: string, qty: number): Promise<ItemConsumeResult> {
    return this.trades.consume(itemKey, qty);
  }

  /** `GET /v1/me/economy/ordered`: the player's ordered orders (products prepared by hand after payment), newest first. */
  async orderedOrders(): Promise<OrderedOrder[]> {
    return this.ordered.list();
  }

  /** `POST …/ordered/{id}/choice`: WAIT or REFUND once the extra days passed; `choice_not_offered` carries `details.choices`. */
  async chooseOrdered(id: string, choice: OrderedChoice): Promise<OrderedChange> {
    return this.ordered.choose(id, choice);
  }

  /** `POST …/ordered/{id}/refund-consent`: allows or withdraws the store being told the order was not delivered. */
  async setOrderedRefundConsent(id: string, consent: boolean): Promise<OrderedChange> {
    return this.ordered.setRefundConsent(id, consent);
  }

  /** `POST …/ordered/{id}/refund-page`: reports the store's refund sheet (OPENED, SUBMITTED, CANCELED); the game opens the sheet itself. */
  async reportOrderedRefundPage(id: string, event: RefundPageEvent): Promise<OrderedOrder> {
    return this.ordered.reportRefundPage(id, event);
  }
}
