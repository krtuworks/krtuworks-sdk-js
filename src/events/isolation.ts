import type { FrozenBatch, QueueState } from '../events.js';

/** How many times in a row a batch is refused with a server error before it is cut in two to find what the server chokes on. */
export const SPLIT_AFTER = 3;
/** How many times in a row one event alone is refused with a server error before it can be given up. */
export const SUSPECT_AFTER = 5;

/**
 * What became of a batch the server refused with an error of its own (a 500): `retry` after a wait, `split` at once,
 * `behind` (one event; the caller puts it behind everything waiting), or `dropped` (one event).
 */
export type Isolation = 'retry' | 'split' | 'behind' | 'dropped';

/**
 * Finds the event a server refuses for ever (a 500 that no wait changes) without blocking the ones behind it and without losing
 * events to an outage. A batch refused {@link SPLIT_AFTER} times in a row goes back as two halves, the second one first, and the
 * queue then sends smaller batches. One event refused {@link SUSPECT_AFTER} times is put at the back of the queue (`others` says something else waits); it is given up
 * only when the server answered another batch of the queue well after its last refusal and then refuses it again, so a server that
 * is simply down never costs an event (and one that stays down leaves the event to the queue's age limit).
 */
export function isolateFailure(state: QueueState, batch: FrozenBatch, now: number, others: boolean): Isolation {
  const held = state.batch;
  if (!held || held.batchId !== batch.batchId) return 'retry';
  held.failures = (held.failures ?? 0) + 1;
  if (batch.events.length > 1) {
    if (held.failures < SPLIT_AFTER) return 'retry';
    const half = Math.ceil(batch.events.length / 2);
    state.pending = [...batch.events.slice(half), ...batch.events.slice(0, half), ...state.pending];
    state.limit = half;
    state.batch = null;
    return 'split';
  }
  const event = batch.events[0]!;
  const suspects = (state.suspects ??= {});
  const suspect = suspects[event.id] ?? { fails: 0, at: 0 };
  if (suspect.fails >= SUSPECT_AFTER && (state.okAt ?? 0) > suspect.at) {
    delete suspects[event.id];
    state.dropped += 1;
    state.batch = null;
    return 'dropped';
  }
  suspects[event.id] = { fails: suspect.fails + 1, at: now };
  if (!others) return 'retry';
  state.batch = null;
  return 'behind';
}

/** The server took a batch: it is up, and what that batch held is not suspected. */
export function acceptedBatch(state: QueueState, batch: FrozenBatch, now: number, others: boolean): void {
  state.okAt = now;
  for (const event of batch.events) delete state.suspects?.[event.id];
  if (!state.pending.length && !others) delete state.limit;
}
