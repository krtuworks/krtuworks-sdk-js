import type { Api } from '../api.js';
import { uuidV7 } from '../ids.js';
import { TRADE_SEND_ATTEMPTS, type ItemBuyResult, type ItemConsumeResult, type Purchase, type PurchaseDuplicate, type PurchaseStore, type Raw } from './model.js';
import { list, num, text, textOrNull, walletOf } from './parse.js';
import { mayHaveReachedServer, retryPause, type EconomyKept } from './store.js';

function storeOf(value: unknown): PurchaseStore | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Raw;
  return { store: text(raw.store), productId: text(raw.productId), accountToken: text(raw.accountToken) };
}

function duplicateOf(value: unknown): PurchaseDuplicate | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Raw;
  return { action: text(raw.action), transactionId: textOrNull(raw.transactionId) };
}

export function purchaseOf(raw: Raw): Purchase {
  const granted = Array.isArray(raw.granted)
    ? list(raw.granted).map((g) => ({ item: text(g.item), scope: textOrNull(g.scope), instanceIds: Array.isArray(g.instanceIds) ? g.instanceIds.map(text) : [], qty: typeof g.qty === 'number' ? g.qty : null, currency: textOrNull(g.currency), amount: typeof g.amount === 'number' ? g.amount : null, insteadOf: textOrNull(g.insteadOf) }))
    : null;
  return {
    id: text(raw.id),
    requestId: text(raw.requestId),
    steamOrderId: textOrNull(raw.steamOrderId),
    status: text(raw.status),
    product: text(raw.product),
    name: text(raw.name),
    currency: text(raw.currency),
    amountMinor: num(raw.amountMinor),
    currencyDecimals: num(raw.currencyDecimals),
    createdAt: text(raw.createdAt),
    failure: textOrNull(raw.failure),
    supportUrl: textOrNull(raw.supportUrl),
    store: storeOf(raw.store),
    duplicate: duplicateOf(raw.duplicate),
    granted,
  };
}

/** One purchase of the player (the server does not ask Steam for it). */
export async function readPurchase(api: Api, owner: string, id: string): Promise<Purchase> {
  const answer = await api.player(`/v1/me/economy/purchases/${encodeURIComponent(id)}`, { owner });
  return purchaseOf(((answer.json ?? {}) as Raw).purchase as Raw);
}

/** The player's purchases, newest first (`limit` 1-50, 20 by default). */
export async function readPurchases(api: Api, owner: string, options: { limit?: number } = {}): Promise<Purchase[]> {
  const answer = await api.player('/v1/me/economy/purchases', { owner, query: { limit: options.limit } });
  return list(((answer.json ?? {}) as Raw).purchases).map(purchaseOf);
}

export interface TradesDeps {
  api: Api;
  kept: EconomyKept;
  subject: () => string | null;
  /** The inventory read (the facade's own). */
  inventory: () => Promise<unknown>;
}

/** Buying an item with currency and using one up: writes of the player's items. */
export class ItemTrades {
  constructor(private readonly d: TradesDeps) {}

  /**
   * `POST /v1/me/economy/items/{key}/buy`: the player pays the item's price in currency. `qty` (1 or more, default 1) is for a
   * consumable item; a permanent item is bought once (`already_owned`). The call gets one request id; when its answer is lost it is
   * sent again with the same id, so the server charges once and answers the stored result (`replayed`). The kept inventory is read
   * again afterwards, so `onChanged` shows the balance and the count as they are now.
   */
  async buy(itemKey: string, qty?: number): Promise<ItemBuyResult> {
    if (qty !== undefined && (!Number.isInteger(qty) || qty < 1)) throw new TypeError('buyItem: qty is a whole number of 1 or more');
    const json: Record<string, unknown> = { requestId: uuidV7() };
    if (qty !== undefined) json.qty = qty;
    const raw = await this.trade(`/v1/me/economy/items/${encodeURIComponent(itemKey)}/buy`, json);
    return {
      item: text(raw.item),
      qty: num(raw.qty),
      wallet: raw.wallet && typeof raw.wallet === 'object' ? walletOf(raw.wallet as Raw) : null,
      count: num(raw.count),
      replayed: raw.replayed === true,
    };
  }

  /**
   * `POST /v1/me/economy/items/{key}/consume`: the player uses up `qty` of a consumable item they hold. Sent again with the same
   * request id when its answer is lost, like `buyItem`; the kept inventory is read again afterwards.
   */
  async consume(itemKey: string, qty: number): Promise<ItemConsumeResult> {
    if (!Number.isInteger(qty) || qty < 1) throw new TypeError('consume: qty is a whole number of 1 or more');
    const raw = await this.trade(`/v1/me/economy/items/${encodeURIComponent(itemKey)}/consume`, { qty, requestId: uuidV7() });
    return { item: text(raw.item), consumed: num(raw.consumed), count: num(raw.count), replayed: raw.replayed === true };
  }

  /**
   * Sends one write of the player's items (a buy or a use) until its terminal answer is known: a result, or a refusal (4xx). A
   * failure that may have reached the server sends the same body, request id included, again after a wait. The write counts for the
   * reads in flight as a fill does, and the kept copy is read again once the end is known.
   */
  private async trade(path: string, json: Record<string, unknown>): Promise<Raw> {
    const owner = this.d.kept.player();
    for (let sent = 1; ; sent += 1) {
      const seq = await this.d.kept.begin(owner);
      try {
        const answer = await this.d.api.player(path, { owner, method: 'POST', json });
        await this.d.kept.finish(owner, seq, true);
        await this.refreshAfterWrite(owner);
        return (answer.json ?? {}) as Raw;
      } catch (err) {
        const reached = mayHaveReachedServer(err);
        await this.d.kept.finish(owner, seq, reached);
        if (!reached || sent >= TRADE_SEND_ATTEMPTS) {
          if (reached) await this.d.kept.markResync(owner);
          throw err;
        }
        await retryPause(sent);
      }
    }
  }

  /** A write finished: a kept copy is marked and read again, so a listener gets the server's balance and counts. */
  private async refreshAfterWrite(owner: string): Promise<void> {
    if (!(await this.d.kept.hasCopy(owner))) return;
    await this.d.kept.markResync(owner);
    if (this.d.subject() === owner) await this.d.inventory().catch(() => undefined);
  }
}
