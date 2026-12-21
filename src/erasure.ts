import { ErasureNote } from './erasureNote.js';
import type { PlayerData } from './playerData.js';
import type { KrtuStore } from './store.js';

export interface ErasureDeps {
  clientId: string;
  store: KrtuStore;
  /** Waits for what is being written for the subject and drops what is written afterwards (`ErasedOwners.fence`); true when the permanent mark for the other clients is in the store. */
  fence: (subject: string) => Promise<boolean>;
  /** Everything the device keeps for a player (the list in `parts.ts`). */
  owners: readonly PlayerData[];
  /** The subject who plays now: the data of a player who plays is never erased. */
  playing: () => string | null;
  /** What the device keeps of the deleted account's own identity (tokens, device key): the last part of the erasure. */
  identity: { release(subject: string): Promise<boolean> };
}

/**
 * Erases what the device keeps for an account that is deleted, and keeps going until it is all gone. A durable note "owner X is to be
 * erased" is written first (the identity of the deleted account leaves the device only after it, see `Identity.noteDeleted`); each part is
 * erased on its own (a part that fails does not stop the others); the stored identity of the account is the last part and goes only once the note
 * is durable; the note goes only when every part is done, that identity included, and the permanent mark for the other clients is in the store, and the next launch finishes
 * what the note still names. A note the store refuses is written again once the parts have been tried. The note names a subject, so a new
 * sign-in of the same person (a new subject) is another player and is never touched.
 */
export class Erasure {
  private readonly running = new Map<string, Promise<void>>();
  private readonly note: ErasureNote;

  constructor(private readonly d: ErasureDeps) {
    this.note = new ErasureNote(d.store, d.clientId);
  }

  /** The account of `subject` is gone: nothing of it stays on this device. */
  erase(subject: string): Promise<void> {
    const running = this.running.get(subject);
    if (running) return running;
    const work = this.work(subject).finally(() => this.running.delete(subject));
    this.running.set(subject, work);
    return work;
  }

  /** A launch finishes what an earlier one left: every subject the note names, except the one who plays now (its data stays, and so does the note: it goes only when the data is gone). */
  async finishLeft(): Promise<void> {
    let named: string[];
    try {
      named = await this.note.named();
    } catch {
      return;
    }
    for (const subject of named) {
      if (subject !== this.d.playing()) await this.erase(subject);
    }
  }

  /** Erases every part for `subject`, each on its own; true when some part could not be erased. */
  private async eraseParts(subject: string): Promise<boolean> {
    let left = false;
    for (const owner of this.d.owners) {
      try {
        await owner.delete?.(subject);
      } catch {
        left = true;
      }
    }
    return left;
  }

  private async work(subject: string): Promise<void> {
    let marked = await this.d.fence(subject);
    const noted = await this.note.settle(subject, true);
    let left = await this.eraseParts(subject);
    // The permanent mark is what lets another client's late write be recognised: until it is in the store the erasure is not done, and the note stays so the next launch writes it.
    if (!marked) {
      marked = await this.d.fence(subject);
      // Another client may have completed a write for the subject while the mark was missing; it recognises itself only once the mark exists, so the parts are cleaned again.
      if (marked && (await this.eraseParts(subject))) left = true;
    }
    if (!marked) left = true;
    if (noted && !left && !(await this.d.identity.release(subject))) left = true;
    if (!left) {
      if (noted) await this.note.settle(subject, false);
    } else if (!noted) {
      // The store refused the note and parts are left: it may have recovered while the parts were tried.
      await this.note.settle(subject, true);
    }
  }
}
