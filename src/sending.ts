import type { AnnouncementsFlushResult } from './announcements.js';
import type { BugFlushResult } from './bugs.js';
import type { CrashFlushResult } from './crashes.js';
import type { FlushResult } from './events.js';
import type { ProgressQueue } from './progress.js';

export interface SendResult {
  progress: Awaited<ReturnType<ProgressQueue['flush']>>;
  crashes: CrashFlushResult;
  bugs: BugFlushResult;
  events: FlushResult;
  announcements: AnnouncementsFlushResult;
}

const SOON_MS = 2000;

export interface SendingDeps {
  /** A failed session open is tried again at each send. */
  ensureSession: () => void;
  /** A guest's play time may be a reason to suggest a Krtuworks ID. */
  remindPlayTime: () => Promise<void>;
  progress: Pick<ProgressQueue, 'flush' | 'resetBackoff' | 'waiting'>;
  crashes: { flush: () => Promise<CrashFlushResult>; resetBackoff: () => void; waiting: () => Promise<number> };
  bugs: { flush: () => Promise<BugFlushResult>; resetBackoff: () => void; waiting: () => Promise<number> };
  events: { flush: (options: { errorsOn: boolean }) => Promise<FlushResult>; resetBackoff: () => void; size: (owner: string) => Promise<number> };
  announcements: { flush: () => Promise<AnnouncementsFlushResult>; waiting: () => Promise<number> };
  /** The owner's switch turned this build off: nothing but progress is sent. */
  switchedOff: () => boolean;
  errorsOn: () => boolean;
  /** The signed-in player's subject, or the anonymous owner. */
  owner: () => string;
}

/** Sends what waits on the device: progress first (it must not wait behind telemetry), then crash and bug reports, then events. */
export class Sending {
  private soon: ReturnType<typeof setTimeout> | null = null;
  private flushing: Promise<SendResult> | null = null;

  constructor(private readonly d: SendingDeps) {}

  /** A send in a moment (a write just happened). */
  schedule(): void {
    this.soon ??= setTimeout(() => {
      this.soon = null;
      void this.flush().catch(() => undefined);
    }, SOON_MS);
    (this.soon as { unref?: () => void }).unref?.();
  }

  /** One send at a time: a call made while one runs gets that one's result. */
  async flush(): Promise<SendResult> {
    this.flushing ??= this.send().finally(() => {
      this.flushing = null;
    });
    return this.flushing;
  }

  private async send(): Promise<SendResult> {
    this.d.ensureSession();
    await this.d.remindPlayTime().catch(() => undefined);
    const progress = await this.d.progress.flush();
    const blocked = this.d.switchedOff();
    const crashes = blocked ? { sent: 0, dropped: [], stoppedBy: 'switched_off' } : await this.d.crashes.flush();
    const bugs = blocked ? { sent: 0, dropped: [], stoppedBy: 'switched_off' } : await this.d.bugs.flush();
    const events = blocked ? { sent: 0, rejected: [], stoppedBy: 'switched_off' } : await this.d.events.flush({ errorsOn: this.d.errorsOn() });
    const announcements = blocked ? { sent: 0, stoppedBy: 'switched_off' } : await this.d.announcements.flush();
    return { progress, crashes, bugs, events, announcements };
  }

  /** What waits on this device for the signed-in player (or the anonymous queue). */
  async waiting(): Promise<{ events: number; progress: number; bugReports: number; crashReports: number; announcementEvents: number }> {
    const owner = this.d.owner();
    return {
      events: await this.d.events.size(owner),
      progress: await this.d.progress.waiting(owner),
      bugReports: await this.d.bugs.waiting(),
      crashReports: await this.d.crashes.waiting(),
      announcementEvents: await this.d.announcements.waiting(),
    };
  }

  /** The queues' waits are over (the player changed, the network is back): they try at once. */
  resetBackoff(): void {
    this.d.events.resetBackoff();
    this.d.progress.resetBackoff();
    this.d.bugs.resetBackoff();
    this.d.crashes.resetBackoff();
  }

  stop(): void {
    if (this.soon) clearTimeout(this.soon);
  }
}
