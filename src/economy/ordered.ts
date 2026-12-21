import type { Api } from '../api.js';
import { KrtuworksError } from '../errors.js';
import { list, text, textOrNull } from './parse.js';
import type { Raw } from './model.js';

/** What the player may choose once the extra days passed. */
export const ORDERED_CHOICES = ['WAIT', 'REFUND'] as const;
export type OrderedChoice = (typeof ORDERED_CHOICES)[number];

/** The records of the store's refund sheet a game reports. */
export const REFUND_PAGE_EVENTS = ['OPENED', 'SUBMITTED', 'CANCELED'] as const;
export type RefundPageEvent = (typeof REFUND_PAGE_EVENTS)[number];

/** Where the player asks the store for the money, for a store where the server cannot refund. */
export interface OrderedRefundPage {
  way: string;
  pageUrl: string | null;
}

/**
 * A product prepared by hand after it is paid. The axes (`payment`, `right`, `preparation`, `stage`, `publish`) are the server's own
 * words: a value this SDK does not know stays as the server sent it and is never read as a known one.
 */
export interface OrderedOrder {
  id: string;
  purchaseId: string;
  /** Set on the list; the answers of a choice, a consent and a page record leave it out. */
  appId: string | null;
  environment: string | null;
  productKey: string;
  payment: string;
  right: string;
  preparation: string;
  stage: string | null;
  publish: string;
  /** The day (YYYY-MM-DD) the order is promised by; the extra days once the promise is missed. */
  readyOn: string | null;
  estimatedReady: string | null;
  choice: string | null;
  /** What the player may choose now; empty when nothing is open. */
  choices: string[];
  refundPage: OrderedRefundPage | null;
  /** Whether the player allowed the store to be told the order was not delivered; null where the store does not ask. */
  refundConsent: boolean | null;
  rejectReason: string | null;
}

/** The answer of a choice or a consent: whether it changed the order, and the order as it is now. */
export interface OrderedChange {
  changed: boolean;
  order: OrderedOrder;
}

export function orderedOrderOf(raw: Raw): OrderedOrder {
  const page = raw.refundPage && typeof raw.refundPage === 'object' ? (raw.refundPage as Raw) : null;
  return {
    id: text(raw.id),
    purchaseId: text(raw.purchaseId),
    appId: textOrNull(raw.appId),
    environment: textOrNull(raw.environment),
    productKey: text(raw.productKey),
    payment: text(raw.payment),
    right: text(raw.right),
    preparation: text(raw.preparation),
    stage: textOrNull(raw.stage),
    publish: text(raw.publish),
    readyOn: textOrNull(raw.readyOn),
    estimatedReady: textOrNull(raw.estimatedReady),
    choice: textOrNull(raw.choice),
    choices: Array.isArray(raw.choices) ? raw.choices.filter((c): c is string => typeof c === 'string') : [],
    refundPage: page ? { way: text(page.way), pageUrl: textOrNull(page.pageUrl) } : null,
    refundConsent: typeof raw.refundConsent === 'boolean' ? raw.refundConsent : null,
    rejectReason: textOrNull(raw.rejectReason),
  };
}

function preparationOf(answer: Raw): OrderedOrder {
  return orderedOrderOf((answer.preparation ?? {}) as Raw);
}

function oneOf<T extends string>(what: string, allowed: readonly T[], value: unknown): T {
  if (!allowed.includes(value as T)) throw new TypeError(`${what} is one of ${allowed.join(', ')}`);
  return value as T;
}

/** The player's ordered orders: the list, the choice, the refund consent and the records of the store's refund page. */
export class OrderedOrders {
  constructor(
    private readonly api: Api,
    private readonly subject: () => string | null,
  ) {}

  private player(): string {
    const subject = this.subject();
    if (!subject) throw new KrtuworksError('signed_out', 'No player is signed in.');
    return subject;
  }

  private path(id: string, step: string): string {
    return `/v1/me/economy/ordered/${encodeURIComponent(id)}/${step}`;
  }

  /** `GET /v1/me/economy/ordered`: the player's ordered orders of this app and environment, newest first (at most 50). */
  async list(): Promise<OrderedOrder[]> {
    const answer = await this.api.player('/v1/me/economy/ordered', { owner: this.player() });
    return list(((answer.json ?? {}) as Raw).orders).map(orderedOrderOf);
  }

  /**
   * `POST /v1/me/economy/ordered/{id}/choice`: WAIT (changeable) or REFUND (final). A choice the order does not offer now is refused
   * `choice_not_offered`; the error's `details.choices` names what is open. The same choice again answers `changed: false`.
   */
  async choose(id: string, choice: OrderedChoice): Promise<OrderedChange> {
    const json = { choice: oneOf('choice', ORDERED_CHOICES, choice) };
    const answer = ((await this.api.player(this.path(id, 'choice'), { owner: this.player(), method: 'POST', json })).json ?? {}) as Raw;
    return { changed: answer.changed === true, order: preparationOf(answer) };
  }

  /**
   * `POST /v1/me/economy/ordered/{id}/refund-consent`: the player allows (or stops allowing) the store to be told the order was not
   * delivered. A store that does not ask refuses `consent_not_asked` (`refundConsent` is null on such an order).
   */
  async setRefundConsent(id: string, consent: boolean): Promise<OrderedChange> {
    if (typeof consent !== 'boolean') throw new TypeError('consent is true or false');
    const answer = ((await this.api.player(this.path(id, 'refund-consent'), { owner: this.player(), method: 'POST', json: { consent } })).json ?? {}) as Raw;
    return { changed: answer.changed === true, order: preparationOf(answer) };
  }

  /**
   * `POST /v1/me/economy/ordered/{id}/refund-page`: reports what happened on the store's own refund sheet, which the game opens itself:
   * OPENED when it is shown, SUBMITTED when the player sent the request, CANCELED when it was closed without one. A store the server
   * refunds itself refuses `refund_page_not_used`; CANCELED with no open sheet refuses `refund_page_not_open`.
   */
  async reportRefundPage(id: string, event: RefundPageEvent): Promise<OrderedOrder> {
    const json = { event: oneOf('event', REFUND_PAGE_EVENTS, event) };
    return preparationOf(((await this.api.player(this.path(id, 'refund-page'), { owner: this.player(), method: 'POST', json })).json ?? {}) as Raw);
  }
}
