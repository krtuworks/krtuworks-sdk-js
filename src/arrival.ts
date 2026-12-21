import type { Announcements } from './announcements.js';
import type { Api } from './api.js';
import type { BugReports } from './bugs.js';
import type { CrashReports } from './crashes.js';
import type { Entitlements } from './entitlements.js';
import type { Files } from './files.js';
import type { Identity } from './identity.js';
import type { PlayerData } from './playerData.js';

export interface MergeSettled {
  previousSubject: string;
  /** Saves the merged account left waiting on this device: the player chooses (files.adoptWaiting / discardWaiting). */
  waitingSaves: Array<{ uploadId: string; slot: string; savedAt: number }>;
}

const PW = /^pw_[A-Za-z0-9_-]{8,120}$/;

export interface ArrivalDeps {
  stopped: () => boolean;
  identity: Pick<Identity, 'player' | 'meta' | 'signInAsGuest' | 'waitingOwners' | 'forgetWaitingOwner'>;
  api: Api;
  announcements: Pick<Announcements, 'arrive'>;
  /** Everything the device keeps for a player (the list in `parts.ts`). */
  owners: readonly PlayerData[];
  bugs: Pick<BugReports, 'checkFixed'>;
  crashes: Pick<CrashReports, 'checkFixed'>;
  files: Pick<Files, 'resume' | 'waitingFor'>;
  licences: Pick<Entitlements, 'ensureLoaded'>;
  /** The player's statistics choice is read. */
  readConsent: () => Promise<void>;
  /** The app wants a play session and the module is on. */
  sessionsOn: () => boolean;
  startSession: () => Promise<unknown>;
  refreshLicences: () => Promise<void>;
  refreshPresence: () => Promise<void>;
  flush: () => Promise<unknown>;
  moduleOn: (module: 'bugReports' | 'crashReports') => boolean;
}

/**
 * What follows a player's arrival: the anonymous queues go to the first player; a merged account's
 * waiting queues move here once the server confirms the merge; the
 * session opens; unfinished saves are finished; the queues are sent. Without a player, a guest the
 * server could not make on an earlier launch is tried again.
 */
export class Arrival {
  private readonly listeners = new Set<(merge: MergeSettled) => void>();

  constructor(private readonly d: ArrivalDeps) {}

  /** Called when a merged account's waiting queues moved to the signed-in player (after the server confirmed). */
  onMergeSettled(listener: (merge: MergeSettled) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async settle(): Promise<void> {
    if (this.d.stopped()) return;
    const player = this.d.identity.player;
    if (!player) {
      if ((await this.d.identity.meta()).guestRequest) await this.d.identity.signInAsGuest().catch(() => undefined);
      return;
    }
    // The launch's announcement read goes beside the rest of the start: nothing waits for it.
    void this.d.announcements.arrive(player.subject).catch(() => undefined);
    for (const owner of this.d.owners) await owner.anonymousStart?.(player.subject);
    await this.settleMerges(player.subject).catch(() => undefined);
    await this.d.readConsent().catch(() => undefined);
    await this.d.licences.ensureLoaded();
    if (this.d.stopped()) return;
    if (this.d.sessionsOn()) await this.d.startSession();
    await this.d.refreshLicences();
    await this.d.refreshPresence();
    await this.d.files.resume().catch(() => undefined);
    await this.d.flush().catch(() => undefined);
    if (this.d.moduleOn('bugReports')) await this.d.bugs.checkFixed().catch(() => undefined);
    if (this.d.moduleOn('crashReports')) await this.d.crashes.checkFixed().catch(() => undefined);
  }

  private async settleMerges(subject: string): Promise<void> {
    for (const previous of await this.d.identity.waitingOwners()) {
      if (previous === subject || !PW.test(previous)) {
        // The same player again (a guest who plays once more) keeps its key: nothing was merged.
        await this.d.identity.forgetWaitingOwner(previous);
        continue;
      }
      const answer = await this.d.api.player('/v1/me/merge-check', { method: 'POST', json: { previousSubject: previous } });
      if (answer.json?.confirmed !== true) continue;
      for (const owner of this.d.owners) await owner.merge?.(previous, subject);
      await this.d.identity.forgetWaitingOwner(previous, true);
      this.tell({ previousSubject: previous, waitingSaves: await this.d.files.waitingFor(previous) });
    }
  }

  private tell(settled: MergeSettled): void {
    for (const listener of this.listeners) {
      try {
        listener(settled);
      } catch {
        // the app's listener
      }
    }
  }
}
