import type { Api } from '../api.js';
import type { CatalogPrice, CatalogProduct, CatalogSubscription, EconomyCatalog, Raw } from './model.js';
import { list, num, text, textOrNull } from './parse.js';

/** What a line gives instead of its item when the player already holds it for good, or null. */
function ifOwnedOf(raw: unknown): CatalogProduct['contents'][number]['ifOwned'] {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Raw;
  return { currency: text(r.currency), amount: num(r.amount), name: text(r.name) };
}

export function catalogOf(raw: Raw): EconomyCatalog {
  return {
    products: list(raw.products).map((p) => {
      const price = p.price && typeof p.price === 'object' ? (p.price as Raw) : null;
      return {
        key: text(p.key),
        name: text(p.name),
        type: (textOrNull(p.type) ?? 'NON_CONSUMABLE') as CatalogProduct['type'],
        period: textOrNull(p.period),
        subscription: p.subscription && typeof p.subscription === 'object'
          ? { state: text((p.subscription as Raw).state) as CatalogSubscription['state'], accessUntil: textOrNull((p.subscription as Raw).accessUntil), autoRenew: (p.subscription as Raw).autoRenew === true }
          : null,
        seasonBound: p.seasonBound === true,
        seasonTrack: p.seasonBound === true ? (textOrNull(p.seasonTrack) ?? 'main') : null,
        contents: list(p.contents).map((c) => ({ item: text(c.item), name: text(c.name), kind: text(c.kind) as CatalogProduct['contents'][number]['kind'], qty: num(c.qty), currency: textOrNull(c.currency), amount: typeof c.amount === 'number' ? c.amount : null, ifOwned: ifOwnedOf(c.ifOwned) })),
        offerId: textOrNull(p.offerId),
        price: price
          ? { currency: text(price.currency), amountMinor: num(price.amountMinor), currencyDecimals: num(price.currencyDecimals), source: text(price.source) as CatalogPrice['source'] }
          : null,
        priceSource: textOrNull(p.priceSource),
        store: p.store && typeof p.store === 'object' ? { productId: text((p.store as Raw).productId) } : null,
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


/** `GET /v1/me/economy/catalog` for `owner`. */
export async function readCatalog(api: Api, owner: string): Promise<EconomyCatalog> {
  const answer = await api.player('/v1/me/economy/catalog', { owner });
  return catalogOf((answer.json ?? {}) as Raw);
}
