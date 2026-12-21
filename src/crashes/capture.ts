import type { ResolvedOptions } from '../config.js';
import { clipText } from '../text.js';
import { type EventPosition, type WireEvent } from '../events.js';
import { base64, uuidV4 } from '../ids.js';
import { crashBody, describeThrown, frameFresh, heapNow, nextFrame, pictureOf } from './body.js';
import {
  BREADCRUMBS,
  BREADCRUMB_DATA_CHARS,
  LOG_CHARS,
  LOG_LINE,
  MAX_PER_LAUNCH,
  MAX_REPLAY_FRAME,
  MAX_SCREENSHOT,
  MAX_WAITING,
  OOM_HEAP_SHARE,
  REPLAY_EDGE,
  REPLAY_SECONDS,
  SAME_CRASH_MS,
  SCREENSHOT_EDGE,
  type CrashFrame,
  type CrashKind,
  type CrashReportInput,
  type CrashSettings,
  type RingFrame,
  type Waiting,
} from './model.js';
import type { CrashQueue } from './queue.js';

/** What a report says of the crash itself (the moment around it is read when it is made). */
export interface MadeReport {
  kind: CrashKind;
  handled: boolean;
  fatal: boolean;
  exceptionType: string | null;
  message: string | null;
  frames: CrashFrame[];
  level: string | null;
  position: EventPosition | null;
}

export interface CaptureDeps {
  opts: ResolvedOptions;
  queue: CrashQueue;
  owner: () => string;
  /** Counts every change of player: equal before and after a wait, no one else played meanwhile (A to B and back to A included). */
  turn: () => number;
  subject: () => string | null;
  sessionId: () => string | null;
  /** The crash module is on and the build is not switched off. */
  allowed: () => boolean;
  /** The player's statistics are on and the build's telemetry is not switched off. */
  statsOn: () => boolean;
  settings: () => CrashSettings;
  level: () => string | null;
  /** The page is in front of the player. */
  inFront: () => boolean;
  keepFixedRecord: (subject: string | null) => Promise<void>;
}

/**
 * What the next report carries (the events and log lines of the player, the last seconds of the canvas) and the making of
 * the report: kept on the device first, with the picture and frames only while the player's statistics are on.
 */
export class CrashCapture {
  private readonly breadcrumbs: Array<{ owner: string; entry: Record<string, unknown> }> = [];
  private logLines: Array<{ owner: string; line: string }> = [];
  private logChars = 0;
  private replay: RingFrame[] = [];
  private replayTimer: ReturnType<typeof setInterval> | null = null;
  private replayEvery = 0;
  private capturing = false;
  private readonly seen = new Map<string, number>();
  private madeThisLaunch = 0;
  private detachHandlers: Array<() => void> = [];

  constructor(private readonly d: CaptureDeps) {}

  private origin(): string | null {
    return typeof location !== 'undefined' && location.origin && location.origin !== 'null' ? location.origin : null;
  }

  // ── What the next report carries ─────────────────────────────────────────

  /** An event the SDK kept: the next report's breadcrumbs. */
  noteEvent(event: WireEvent): void {
    const entry: Record<string, unknown> = { at: event.createdAt, type: event.type };
    if (event.data && JSON.stringify(event.data).length <= BREADCRUMB_DATA_CHARS) entry.data = event.data;
    this.breadcrumbs.push({ owner: this.d.owner(), entry });
    if (this.breadcrumbs.length > BREADCRUMBS) this.breadcrumbs.shift();
  }

  log(message: string): void {
    const line = `${new Date().toISOString()} ${clipText(String(message), LOG_LINE)}`;
    this.logLines.push({ owner: this.d.owner(), line });
    this.logChars += line.length + 1;
    while (this.logChars > LOG_CHARS && this.logLines.length) this.logChars -= this.logLines.shift()!.line.length + 1;
  }

  /** What was kept for `from` is `to`'s from now on. */
  reassign(from: string, to: string): void {
    for (const item of [...this.breadcrumbs, ...this.logLines]) if (item.owner === from) item.owner = to;
  }

  // ── The frame sequence ───────────────────────────────────────────────────

  /** The studio's settings changed (or the player's statistics): the frame sequence follows them. */
  applySettings(): void {
    const s = this.d.settings();
    const want = this.d.opts.crashCanvas && this.d.allowed() && this.d.statsOn() && s.media ? Math.round(1000 / s.framesPerSecond) : 0;
    if (want === this.replayEvery) return;
    this.stopReplay();
    this.replayEvery = want;
    if (!want) return;
    this.replayTimer = setInterval(() => void this.takeReplayFrame().catch(() => undefined), want);
    (this.replayTimer as { unref?: () => void }).unref?.();
  }

  stopReplay(): void {
    if (this.replayTimer) clearInterval(this.replayTimer);
    this.replayTimer = null;
    this.replayEvery = 0;
    this.replay = [];
  }

  /** One small frame of the game's canvas, taken right after the game drew it, into the ring of the last 15 seconds. */
  private async takeReplayFrame(): Promise<void> {
    if (this.capturing || !this.d.inFront()) return;
    const source = this.d.opts.crashCanvas?.();
    if (!source) return;
    this.capturing = true;
    // The frame is the player's who plays as it is taken; when anyone else played while it was made (A to B
    // and back to A included), the canvas may have shown them and the frame is dropped.
    const owner = this.d.owner();
    const turn = this.d.turn();
    try {
      await nextFrame();
      // The frame's time is when the canvas is copied (pictureOf draws it before its first wait), not when the
      // encoding ends: an encoding that finishes after time in the background is of then, and too old.
      const takenMs = Date.now();
      const picture = await pictureOf(source, REPLAY_EDGE, 0.6);
      if (!picture || picture.bytes.length > MAX_REPLAY_FRAME || !this.replayEvery || this.d.owner() !== owner || this.d.turn() !== turn) return;
      const now = Date.now();
      if (!frameFresh(takenMs, now)) return;
      // Another player's frames and frames older than the ring's seconds never stay.
      this.replay = this.replay.filter((f) => f.owner === owner && frameFresh(f.takenMs, now));
      this.replay.push({ owner, takenMs, at: new Date(takenMs).toISOString(), image: base64(picture.bytes) });
      const keep = Math.round((REPLAY_SECONDS * 1000) / this.replayEvery);
      if (this.replay.length > keep) this.replay.splice(0, this.replay.length - keep);
    } finally {
      this.capturing = false;
    }
  }

  // ── The page's handlers ──────────────────────────────────────────────────

  /** Errors the page did not catch. Outside a browser the process may end before a report is kept: the game calls reportCrash itself. */
  attachHandlers(): void {
    const w = typeof window !== 'undefined' && typeof window.addEventListener === 'function' ? window : null;
    if (!w) return;
    const onError = (e: ErrorEvent) => {
      // A script of another origin: the browser hides everything about it.
      if (!e.error && (!e.message || /^script error\.?$/i.test(e.message))) return;
      const thrown = e.error ?? { name: 'Error', message: e.message, stack: e.filename ? `Error\n    at ${e.filename}:${e.lineno}:${e.colno}` : undefined };
      void this.capture(thrown, { handled: false }).catch(() => undefined);
    };
    const onRejection = (e: PromiseRejectionEvent) => void this.capture(e.reason, { handled: false }).catch(() => undefined);
    w.addEventListener('error', onError);
    w.addEventListener('unhandledrejection', onRejection);
    this.detachHandlers.push(() => w.removeEventListener('error', onError), () => w.removeEventListener('unhandledrejection', onRejection));
  }

  detach(): void {
    for (const detach of this.detachHandlers) detach();
    this.detachHandlers = [];
  }

  // ── Making a report ──────────────────────────────────────────────────────

  /** An error the page did not catch, or one the game reports: one report, at most once a minute for the same crash. */
  async capture(thrown: unknown, input: CrashReportInput & { fatal?: boolean }, kind: CrashKind = 'EXCEPTION'): Promise<{ reportId: string } | null> {
    if (!this.d.allowed()) return null;
    const { exceptionType, message, frames } = describeThrown(thrown, this.origin());
    return this.make({ kind, handled: input.handled ?? false, fatal: input.fatal ?? false, exceptionType, message, frames, level: input.level ?? null, position: input.position ?? null });
  }

  async make(r: MadeReport): Promise<{ reportId: string } | null> {
    const now = Date.now();
    const top = r.frames.find((f) => f.inApp) ?? r.frames[0];
    const same = `${r.kind}|${r.exceptionType}|${r.message}|${top?.file}:${top?.line}`;
    if ((this.seen.get(same) ?? 0) > now || this.madeThisLaunch >= MAX_PER_LAUNCH) return null;
    this.seen.set(same, now + SAME_CRASH_MS);
    // Everything the report says of the moment is read now, before any wait: a player who signs in
    // meanwhile lends it nothing (their session, level, choice or frames).
    const owner = this.d.owner();
    const subject = this.d.subject();
    const statsOn = this.d.statsOn();
    const media = statsOn && this.d.settings().media && !!this.d.opts.crashCanvas;
    const heap = heapNow();
    const sessionId = this.d.sessionId();
    const level = r.level ?? this.d.level();
    const own = <T extends { owner: string }>(items: T[]) => items.filter((i) => i.owner === owner);
    const crumbs = own(this.breadcrumbs).map((b) => b.entry);
    const log = own(this.logLines).map((l) => l.line).join('\n');
    const ownFrames = media ? own(this.replay).filter((f) => frameFresh(f.takenMs, now)).map((f) => ({ at: f.at, image: f.image })) : [];
    const source = media && r.kind !== 'OOM' ? this.d.opts.crashCanvas?.() : null;
    // The picture is drawn from the canvas as it is now (the copy is made before the first wait).
    const shot = source ? pictureOf(source, SCREENSHOT_EDGE, 0.8).catch(() => null) : Promise.resolve(null);
    if ((await this.d.queue.count(owner)) >= MAX_WAITING) return null;
    this.madeThisLaunch += 1;
    const reportId = uuidV4();
    const body = crashBody({
      reportId,
      kind: r.kind,
      handled: r.handled,
      fatal: r.fatal,
      exceptionType: r.exceptionType,
      message: r.message,
      frames: r.frames,
      opts: this.d.opts,
      sessionId,
      occurredAt: new Date(now).toISOString(),
      memory: heap ? { usedMb: heap.usedMb, availableMb: heap.availableMb, lowMemory: heap.share >= OOM_HEAP_SHARE } : null,
      statsOn,
      level,
      position: r.position,
      breadcrumbs: crumbs,
      log,
    });
    const screenshot = await shot;
    const replay = ownFrames.length ? ownFrames : null;
    const waiting: Waiting = { reportId, madeAt: now, body, screenshot: screenshot && screenshot.bytes.length <= MAX_SCREENSHOT ? screenshot : null, replay, crashId: null, wants: null };
    await this.d.queue.add(owner, waiting);
    await this.d.keepFixedRecord(subject);
    return { reportId };
  }
}
