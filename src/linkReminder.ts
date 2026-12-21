import type { KrtuStore } from './store.js';

/** Why the SDK suggests a guest links a Krtuworks ID now. */
export type LinkReminderReason = 'first_achievement' | 'first_save' | 'play_time';

interface LinkReminderState {
  shownAt: number | null;
  achievement: boolean;
  save: boolean;
  playSeconds: number;
}

export interface LinkReminderDeps {
  clientId: string;
  store: KrtuStore;
  /** The signed-in player's subject and kind. */
  player: () => { subject: string; kind: string } | null;
  /** The remote config's `linkReminder` setting. */
  setting: () => { enabled?: boolean; afterMinutes?: number; everyDays?: number };
  /** Seconds of active play in this launch. */
  activeSeconds: () => number;
}

/** Tells the game when a guest has something to lose and the app's `linkReminder` setting says it is time. */
export class LinkReminder {
  private readonly listeners = new Set<(reason: LinkReminderReason) => void>();
  private countedActive = 0;

  constructor(private readonly d: LinkReminderDeps) {}

  /**
   * Called at the moments a guest has something to lose (the first achievement, the first save, a while
   * of play) when the app's `linkReminder` setting says it is time: the game shows its own prompt and,
   * if the player agrees, calls `signIn()`. Remote config `linkReminder`: `{ enabled, afterMinutes, everyDays }`
   * (default on, 30 minutes, every 3 days).
   */
  onRemind(listener: (reason: LinkReminderReason) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** The account is gone: what was counted toward its reminders goes. */
  async delete(owner: string): Promise<void> {
    await this.d.store.delete(this.key(owner));
  }

  private key(owner: string): string {
    return `krtu:${this.d.clientId}:linkReminder:${owner}`;
  }

  async remind(reason: LinkReminderReason): Promise<void> {
    const player = this.d.player();
    if (player?.kind !== 'guest' || !this.listeners.size) return;
    const setting = this.d.setting();
    if (setting.enabled === false) return;
    const key = this.key(player.subject);
    const state = (await this.d.store.get<LinkReminderState>(key)) ?? { shownAt: null, achievement: false, save: false, playSeconds: 0 };
    const active = this.d.activeSeconds();
    state.playSeconds += Math.max(0, active - this.countedActive);
    this.countedActive = active;
    let due = false;
    if (reason === 'first_achievement' && !state.achievement) due = state.achievement = true;
    if (reason === 'first_save' && !state.save) due = state.save = true;
    if (reason === 'play_time') due = state.playSeconds >= (setting.afterMinutes ?? 30) * 60;
    const quietMs = (setting.everyDays ?? 3) * 86_400_000;
    const show = due && (state.shownAt === null || Date.now() - state.shownAt >= quietMs);
    if (show) state.shownAt = Date.now();
    await this.d.store.set(key, state);
    if (!show) return;
    for (const listener of this.listeners) {
      try {
        listener(reason);
      } catch {
        // the app's listener
      }
    }
  }
}
