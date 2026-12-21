import type { Api } from '../api.js';
import { KrtuworksError } from '../errors.js';
import { DEFAULT_SLOT_GROUP, FILL_SEND_ATTEMPTS, type EconomyInventory, type PendingFill, type Raw, type SlotFillResult } from './model.js';
import { groupOf, patched, slotKey, slotOf, text, walletOf } from './parse.js';
import { mayHaveReachedServer, retryPause, type EconomyKept } from './store.js';

export interface SlotsDeps {
  api: Api;
  kept: EconomyKept;
  subject: () => string | null;
  /** The inventory read (the facade's own: it resumes the pending fills first). */
  inventory: () => Promise<EconomyInventory>;
}

/** The currency fill of a slot: one fill at a time per slot, sent again until the server's terminal answer is known. */
export class SlotFills {
  /** The fills of this instance that have not ended, by player and slot: a second fill of the slot joins or waits for it. */
  private readonly fills = new Map<string, { itemKey: string; promise: Promise<SlotFillResult> }>();

  constructor(private readonly d: SlotsDeps) {}

  /**
   * Buys a slot item with currency into the empty slot `index` (the number the player sees) of the slot group `group` (default `default`; a slot is
   * its group and its number, so slot 1 of two groups are two slots with their own pending fills), for the slot version
   * the last inventory read showed (it is read first when this player has none kept). A slot version is filled
   * once: a repeat of a fill whose answer was lost is answered `replayed` and charged nothing. `slot_version_stale`
   * means the slot changed since it was read: the inventory is read again (and `onChanged` called) before the error
   * reaches the game, so the game shows the slot as it is now.
   */
  async fill(index: number, itemKey: string, group: string = DEFAULT_SLOT_GROUP): Promise<SlotFillResult> {
    const owner = this.d.kept.player();
    const id = `${owner}:${slotKey(group, index)}`;
    for (let running = this.fills.get(id); running; running = this.fills.get(id)) {
      if (running.itemKey === itemKey) return running.promise;
      await running.promise.catch(() => undefined);
    }
    return this.track(id, itemKey, this.fillOnce(owner, group, index, itemKey));
  }

  /** Keeps `promise` as the fill running for `id` until it ends; nobody awaiting it is not an unhandled failure. */
  private track(id: string, itemKey: string, promise: Promise<SlotFillResult>): Promise<SlotFillResult> {
    const entry = {
      itemKey,
      promise: promise.finally(() => {
        if (this.fills.get(id) === entry) this.fills.delete(id);
      }),
    };
    this.fills.set(id, entry);
    entry.promise.catch(() => undefined);
    return entry.promise;
  }

  /** Sends a fill that was left pending again in the background (its answer is for whoever joins it). */
  resume(owner: string, fill: PendingFill): void {
    const id = `${owner}:${slotKey(groupOf(fill), fill.index)}`;
    if (!this.fills.has(id)) void this.track(id, fill.itemKey, this.send(owner, fill, true));
  }

  private async fillOnce(owner: string, group: string, index: number, itemKey: string): Promise<SlotFillResult> {
    let readTried = false;
    for (;;) {
      await this.d.kept.dropExpired(owner);
      const step = await this.d.kept.claim(owner, group, index, itemKey, readTried);
      if ('fill' in step) return this.send(owner, step.fill, false);
      if ('pending' in step) {
        // The earlier fill of this slot has no known end yet: it is sent again as it was, never as a new request.
        const pending = step.pending;
        try {
          const result = await this.send(owner, pending, true);
          if (pending.itemKey === itemKey) return result;
        } catch (err) {
          if (pending.itemKey === itemKey || (await this.d.kept.pendingOf(owner)).some((p) => p.requestId === pending.requestId)) throw err;
        }
        continue;
      }
      // No copy, or one a fill answered late left unsure: read it first (a read that fails leaves the copy as it is: a stale version is refused without a charge).
      await this.d.inventory().catch((err: unknown) => {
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
      if (this.d.subject() !== owner) {
        await this.d.kept.dropPending(owner, fill.requestId, true);
        throw new KrtuworksError('signed_out', 'No player is signed in.');
      }
      if (!this.d.kept.young(fill)) await this.expire(owner, fill, last);
      try {
        const result = await this.sendOnce(owner, fill);
        await this.d.kept.dropPending(owner, fill.requestId, false);
        if (uncertain || (await this.d.kept.copyNeedsRead(owner))) void this.d.inventory().catch(() => undefined);
        return result;
      } catch (err) {
        last = err;
        if (!mayHaveReachedServer(err)) {
          await this.d.kept.dropPending(owner, fill.requestId, true);
          if (uncertain || (err instanceof KrtuworksError && err.code === 'slot_version_stale')) await this.d.inventory().catch(() => undefined);
          throw err;
        }
        if (!uncertain) {
          uncertain = true;
          await this.d.kept.markResync(owner);
          await this.d.kept.announce(owner);
        }
        if (sent >= FILL_SEND_ATTEMPTS) throw err;
        await retryPause(sent);
      }
    }
  }

  /** Too old to send (a long wait, a sleeping device, a clock set back): the server's truth is read instead, never a new send. */
  private async expire(owner: string, fill: PendingFill, last: unknown): Promise<never> {
    await this.d.kept.dropExpired(owner);
    await this.d.kept.dropPending(owner, fill.requestId, true);
    // One independent read: a game that only listens to onChanged shows the server's state. A failed read keeps the copy marked stale.
    await this.d.inventory().catch(() => undefined);
    throw new KrtuworksError('fill_expired', 'The fill is too old to be sent again; the inventory is read for the current state.', 0, null, {}, last);
  }

  /** One send of `fill` and what its answer does to the kept copy. */
  private async sendOnce(owner: string, fill: PendingFill): Promise<SlotFillResult> {
    const seq = await this.d.kept.begin(owner);
    let answer;
    try {
      const group = groupOf(fill);
      const path = group === DEFAULT_SLOT_GROUP ? `/v1/me/economy/slots/${fill.index}/fill` : `/v1/me/economy/slot-groups/${encodeURIComponent(group)}/slots/${fill.index}/fill`;
      answer = await this.d.api.player(path, { owner, method: 'POST', json: { itemKey: fill.itemKey, emptyVersion: fill.emptyVersion, requestId: fill.requestId } });
    } catch (err) {
      // A fill that may have reached the server counts as a write: reads in flight may predate it.
      await this.d.kept.finish(owner, seq, mayHaveReachedServer(err));
      throw err;
    }
    const { overlapped } = await this.d.kept.finish(owner, seq, true);
    const raw = (answer.json ?? {}) as Raw;
    const result: SlotFillResult = {
      slot: slotOf((raw.slot ?? {}) as Raw, text(raw.group) || groupOf(fill)),
      wallet: raw.wallet && typeof raw.wallet === 'object' ? walletOf(raw.wallet as Raw) : null,
      instanceId: text(raw.instanceId),
      replayed: raw.replayed === true,
    };
    const { taken } = await this.d.kept.keepIfNewer(owner, seq, (current) => (current ? patched(current, result) : null), { carryResync: true, unsure: overlapped, ended: fill.requestId });
    if (!taken) {
      // An answer newer than this fill is in the copy already. The slot this fill filled is written into it (only while the
      // copy still shows that slot empty at the version the fill named); the balance cannot be told (the server's commit order
      // is not the answer order), so the copy is marked for a new read, which is tried now and again before the next fill.
      await this.d.kept.keepFilledSlot(owner, result, fill.emptyVersion);
    } else if (overlapped) {
      // Another request of this device was in flight with this one: the server may have committed them in the other order, so this
      // answer's balance can be the older one. The copy is marked and read again (the answer order cannot tell).
      await this.d.kept.markResync(owner);
    }
    return result;
  }
}
