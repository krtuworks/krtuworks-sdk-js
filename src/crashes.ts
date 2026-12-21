import type { Api } from './api.js';
import type { ResolvedOptions } from './config.js';
import type { WireEvent } from './events.js';
import type { KrtuStore } from './store.js';
import { CrashCapture } from './crashes/capture.js';
import { CrashFixes } from './crashes/fixed.js';
import { CrashLaunches } from './crashes/launches.js';
import type { CrashedLastTime, CrashFlushResult, CrashIssueView, CrashKind, CrashReportInput, CrashSettings } from './crashes/model.js';
import { CrashQueue } from './crashes/queue.js';
import { CrashSender } from './crashes/send.js';
import { allOf } from './playerData.js';

export type { CrashFrame, CrashKind, CrashedLastTime, CrashFlushResult, CrashIssueView, CrashReportInput, CrashSettings } from './crashes/model.js';
export { crashBody, describeThrown, frameFresh, parseStack, pictureOf } from './crashes/body.js';
export { newlyFixedIssues } from './crashes/fixed.js';
export { judgeLaunches } from './crashes/launches.js';

/**
 * Crash reports: errors the page did not catch (and the ones the game reports), hangs of the main
 * loop, and launches that ended in front of the player without closing (out of memory when the heap
 * was at its limit). A report is kept on the device first and sent when it can be, its picture and
 * frame sequence right after it when the server asks for them. The server always takes the crash
 * itself; what the player did and where, the picture and the frames only while their statistics are on.
 */
export class CrashReports {
  private readonly queue: CrashQueue;
  private readonly capturer: CrashCapture;
  private readonly launches: CrashLaunches;
  private readonly sender: CrashSender;
  private readonly fixes: CrashFixes;

  constructor(
    private readonly opts: ResolvedOptions,
    store: KrtuStore,
    api: Api,
    private readonly owner: () => string,
    /** Counts every change of player: equal before and after a wait, no one else played meanwhile (A to B and back to A included). */
    turn: () => number,
    subject: () => string | null,
    sessionId: () => string | null,
    /** The crash module is on and the build is not switched off. */
    allowed: () => boolean,
    /** The player's statistics are on and the build's telemetry is not switched off. */
    statsOn: () => boolean,
    settings: () => CrashSettings,
    level: () => string | null,
  ) {
    const clientId = opts.clientId;
    this.queue = new CrashQueue({ clientId, store });
    this.fixes = new CrashFixes({ clientId, store, api, subject });
    const keepFixedRecord = (who: string | null) => this.fixes.keepRecord(who);
    this.capturer = new CrashCapture({ opts, queue: this.queue, owner, turn, subject, sessionId, allowed, statsOn, settings, level, inFront: () => this.launches.inFront, keepFixedRecord });
    this.launches = new CrashLaunches({
      opts,
      store,
      owner,
      sessionId,
      allowed,
      settings,
      report: (r) => this.capturer.make(r),
      keepReport: (who, waiting) => this.queue.add(who, waiting),
      keepFixedRecord,
    });
    this.sender = new CrashSender({ api, queue: this.queue, subject });
  }

  /**
   * Reads how earlier launches ended, then starts this launch's beat, the hang watch and (unless the
   * game turned them off) the page's handlers for uncaught errors.
   */
  async start(): Promise<void> {
    await this.launches.start();
    if (this.opts.captureCrashes) this.capturer.attachHandlers();
    this.applySettings();
  }

  /** The launch closed cleanly (the page went away, the game shut the SDK down): no crash to tell next time. */
  async end(): Promise<void> {
    this.capturer.detach();
    this.capturer.stopReplay();
    await this.launches.end();
  }

  /** The page is in front of the player or not; a page in the background is neither watched for hangs nor counted as crashed when it is closed. */
  setForeground(foreground: boolean): void {
    this.launches.setForeground(foreground);
  }

  /** An event the SDK kept: the next report's breadcrumbs. */
  noteEvent(event: WireEvent): void {
    this.capturer.noteEvent(event);
  }

  log(message: string): void {
    this.capturer.log(message);
  }

  /** The studio's settings changed (or the player's statistics): the frame sequence follows them. */
  applySettings(): void {
    this.capturer.applySettings();
  }

  /** An error the page did not catch, or one the game reports: one report, at most once a minute for the same crash. */
  async capture(thrown: unknown, input: CrashReportInput & { fatal?: boolean }, kind: CrashKind = 'EXCEPTION'): Promise<{ reportId: string } | null> {
    return this.capturer.capture(thrown, input, kind);
  }

  /** How the last launch ended, when it ended without closing in front of the player; told to a listener added later too. */
  crashedLastTime(): CrashedLastTime | null {
    return this.launches.crashedLastTime();
  }

  /** Told at once when the last launch ended so (the SDK reads it while it starts), never later. */
  onCrashedLastTime(listener: (crash: CrashedLastTime) => void): void {
    this.launches.onCrashedLastTime(listener);
  }

  async waiting(): Promise<number> {
    return this.queue.count(this.owner());
  }

  /** Hands one owner's waiting reports and history to another (the anonymous queue to the first player, a confirmed merge). */
  async move(from: string, to: string): Promise<void> {
    if (from === to) return;
    this.capturer.reassign(from, to);
    await this.queue.move(from, to);
  }

  async drop(owner: string): Promise<void> {
    await allOf([() => this.queue.drop(owner), () => this.fixes.forget(owner)]);
  }

  async flush(now = Date.now()): Promise<CrashFlushResult> {
    return this.sender.flush(now);
  }

  resetBackoff(): void {
    this.sender.resetBackoff();
  }

  async mine(): Promise<CrashIssueView[]> {
    return this.fixes.mine();
  }

  /** At a player's arrival: only when this device keeps a record for them (they crashed here, or the app read their crashes). */
  async checkFixed(): Promise<void> {
    await this.fixes.check();
  }

  onFixed(listener: (issue: CrashIssueView) => void): () => void {
    return this.fixes.onFixed(listener);
  }
}
