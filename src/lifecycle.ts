import type { Announcements } from './announcements.js';
import type { Identity, IdentityChange } from './identity.js';
import type { SessionKeeper } from './sessions.js';
import type { Erasure } from './erasure.js';

export interface LifecycleDeps {
  identity: Pick<Identity, 'load' | 'player' | 'onChange' | 'onDeleted' | 'heard' | 'toldSoFar' | 'beginSignOut' | 'holds' | 'finishSignOut'>;
  sessions: Pick<SessionKeeper, 'session' | 'start' | 'end' | 'close'>;
  announcements: Pick<Announcements, 'playerChanged'>;
  /** The app wants a play session and the module is on. */
  sessionsOn: () => boolean;
  flush: () => Promise<unknown>;
  /** What the last player's answers left in memory is let go. */
  forgetPlayer: () => void;
  /** Erases what the device keeps for an account that is deleted, across launches. */
  erasure: Pick<Erasure, 'erase' | 'finishLeft'>;
  /** Deletes what another client of this device left for an owner that was erased (see `ErasedOwners.sweep`). */
  sweepErased: () => Promise<void>;
  /** The queues' waits are over: they try at once. */
  resetBackoff: () => void;
  /** What follows a player's arrival. */
  settle: () => Promise<void>;
}

/** Who plays and for how long the SDK runs: sign-out, a player's change, and what follows an arrival. */
export class Lifecycle {
  /** Set by `stop`: nothing opens again afterwards (a late sign-in answer included). */
  private halted = false;
  private sessionOwner: string | null = null;
  private settling: Promise<void> = Promise.resolve();
  private erasing: Promise<void> = Promise.resolve();

  constructor(private readonly d: LifecycleDeps) {}

  get stopped(): boolean {
    return this.halted;
  }

  stop(): void {
    this.halted = true;
  }

  /** Loads the player the device kept; their session, when they go on, is the one of this launch. */
  async load(): Promise<void> {
    this.sessionOwner = (await this.d.identity.load())?.subject ?? null;
    // The erasure the note names writes the marks it had not (a refused store); the sweep that follows knows the owners of every mark.
    const sweep = () => this.d.sweepErased().catch(() => undefined);
    this.erasing = this.d.erasure.finishLeft().then(sweep, sweep);
  }

  /** Starts to follow the player's changes; returns what stops it. */
  listen(): () => void {
    const stopChanges = this.d.identity.onChange((change) => this.changed(change));
    // An account the server says is gone for a player who already left this device: what the device kept for it is erased too.
    const stopDeleted = this.d.identity.onDeleted((subject) => {
      if (!this.halted) this.erasing = Promise.all([this.erasing, this.d.erasure.erase(subject)]).then(() => undefined);
    });
    return () => {
      stopChanges();
      stopDeleted();
    };
  }

  /** The work that follows a player's arrival starts. */
  begin(): void {
    this.settling = this.d.settle();
  }

  /**
   * Waits for the work that follows a player's arrival, a sign-in's included whose notice the listeners had not yet heard, and what that work starts:
   * a sign-in inside the launch's settle tells a notice whose listener chains the arrival after the settle this wait already holds. A round repeats
   * until one ends with nothing told or chained since it began.
   */
  async ready(): Promise<void> {
    for (;;) {
      const told = this.d.identity.toldSoFar;
      const settling = this.settling;
      const erasing = this.erasing;
      await this.d.identity.heard();
      await settling;
      await erasing;
      if (told === this.d.identity.toldSoFar && settling === this.settling && erasing === this.erasing) return;
    }
  }

  /**
   * Sends what is queued, ends the session and forgets the player. Whom it signs out is fixed when it
   * starts: a player who signs in while the queue is being sent stays signed in, with their session.
   */
  async signOut(): Promise<void> {
    const { identity, sessions } = this.d;
    const ticket = await identity.beginSignOut();
    await this.d.flush().catch(() => undefined);
    // A new sign-in of the same player keeps the session going: only the sign-in the sign-out is for ends it.
    const ended = this.sessionOwner === ticket.subject && identity.holds(ticket);
    if (ended) await sessions.end();
    const signedOut = await identity.finishSignOut(ticket);
    // The player signed in again in another tab while this one ended the session: it plays on, with a session.
    if (ended && !signedOut && !this.halted && identity.player?.subject === ticket.subject && !sessions.session && this.d.sessionsOn()) {
      void sessions.start();
    }
  }

  private changed(change: IdentityChange): void {
    if (change.type === 'merging' || this.halted) return;
    if (change.type === 'signed_out' && change.reason === 'account_deleted' && change.subject) this.erasing = Promise.all([this.erasing, this.d.erasure.erase(change.subject)]).then(() => undefined);
    if (change.type === 'merged' || change.type === 'signed_out' || change.type === 'deletion_pending' || change.type === 'sanctioned') {
      this.leave();
      this.sessionOwner = null;
      return;
    }
    // A guest that became a Krtuworks ID is the same player: its session goes on.
    if (this.sessionOwner !== change.player.subject) this.leave();
    this.sessionOwner = change.player.subject;
    this.d.resetBackoff();
    this.settling = this.settling.then(() => this.d.settle()).catch(() => undefined);
  }

  /** The last player is gone: their session ends and nothing of them stays in memory. */
  private leave(): void {
    this.d.sessions.close();
    this.d.forgetPlayer();
    this.d.announcements.playerChanged();
  }
}
