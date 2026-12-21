import type { ResolvedOptions } from '../config.js';
import { ANONYMOUS } from '../playerData.js';
import { uuidV4 } from '../ids.js';
import { withLock } from '../locks.js';
import type { KrtuStore } from '../store.js';
import { crashBody, heapNow } from './body.js';
import { BEAT_MS, DEAD_AFTER_MS, EARLY_MS, LOOP_WINDOW_MS, OOM_HEAP_SHARE, SAME_CRASH_MS, type CrashedLastTime, type CrashSettings, type Launch, type Waiting } from './model.js';
import type { MadeReport } from './capture.js';

/**
 * Launches of earlier runs that are over (not seen for DEAD_AFTER_MS): which ended in front of the
 * player without closing, which of those were out of memory (the heap near its limit at the last
 * beat), and whether the last two such ends came within their first seconds (a crash loop).
 */
export function judgeLaunches(launches: Launch[], now: number, earlierEnds: number[]): { dead: Launch[]; crashed: Launch[]; oom: Launch[]; ends: number[]; crashLoop: boolean } {
  const dead = launches.filter((l) => !(now - l.beatAt <= DEAD_AFTER_MS)).sort((a, b) => a.beatAt - b.beatAt);
  const crashed = dead.filter((l) => l.foreground);
  const oom = crashed.filter((l) => l.heap !== null && l.heap >= OOM_HEAP_SHARE);
  let ends = earlierEnds.filter((t) => now - t < LOOP_WINDOW_MS);
  for (const l of crashed) ends = l.beatAt - l.startedAt < EARLY_MS ? [...ends, l.beatAt] : [];
  return { dead, crashed, oom, ends: ends.slice(-5), crashLoop: ends.length >= 2 };
}


export interface LaunchesDeps {
  opts: ResolvedOptions;
  store: KrtuStore;
  owner: () => string;
  sessionId: () => string | null;
  /** The crash module is on and the build is not switched off. */
  allowed: () => boolean;
  settings: () => CrashSettings;
  /** Makes the report of a hang. */
  report: (r: MadeReport) => Promise<unknown>;
  /** Keeps an out-of-memory report of an earlier launch for its player. */
  keepReport: (owner: string, waiting: Waiting) => Promise<void>;
  /** A player whose launch ended in front of them is told of its fix too. */
  keepFixedRecord: (subject: string | null) => Promise<void>;
}

/**
 * This launch's heartbeat on the device, the hang watch, and the verdict on earlier launches: which ended in
 * front of the player without closing, which of those ran out of memory, whether they came in a loop.
 */
export class CrashLaunches {
  private readonly launch: Launch;
  private beatTimer: ReturnType<typeof setInterval> | null = null;
  private lastTick = 0;
  private foreground = true;
  private hungUntil = 0;
  private loopCleared = false;
  private lastTime: CrashedLastTime | null = null;
  private readonly listeners: Array<(crash: CrashedLastTime) => void> = [];
  /** Launches that looked alive when this one started (a relaunch within DEAD_AFTER_MS of a crash): judged once more when their time is up. */
  private watching = new Set<string>();
  private recheckAt = 0;

  constructor(private readonly d: LaunchesDeps) {
    const now = Date.now();
    this.launch = { id: uuidV4(), owner: d.owner(), build: d.opts.build, sessionId: null, startedAt: now, beatAt: now, foreground: true, heap: null, usedMb: null, availableMb: null };
  }

  private get launchPrefix(): string {
    return `krtu:${this.d.opts.clientId}:launch:`;
  }

  private get loopKey(): string {
    return `krtu:${this.d.opts.clientId}:crashLoop`;
  }

  /** In front of the player now. */
  get inFront(): boolean {
    return this.foreground;
  }

  /** Reads how earlier launches ended, then starts this launch's beat and the hang watch. */
  async start(): Promise<void> {
    await this.judgeEarlier().catch(() => undefined);
    await this.beat().catch(() => undefined);
    this.lastTick = Date.now();
    this.beatTimer = setInterval(() => this.tick(), 1000);
    (this.beatTimer as { unref?: () => void }).unref?.();
  }

  /** The launch closed cleanly (the page went away, the game shut the SDK down): no crash to tell next time. */
  async end(): Promise<void> {
    if (this.beatTimer) clearInterval(this.beatTimer);
    this.beatTimer = null;
    await this.d.store.delete(`${this.launchPrefix}${this.launch.id}`);
    await this.d.store.delete(this.loopKey);
  }

  /** The page is in front of the player or not; a page in the background is neither watched for hangs nor counted as crashed when it is closed. */
  setForeground(foreground: boolean): void {
    this.foreground = foreground;
    this.lastTick = Date.now();
    void this.beat().catch(() => undefined);
  }

  private tick(): void {
    const now = Date.now();
    const gap = now - this.lastTick - 1000;
    this.lastTick = now;
    const hang = this.d.settings().hangSeconds * 1000;
    if (this.foreground && gap >= hang && now > this.hungUntil && this.d.allowed()) {
      this.hungUntil = now + SAME_CRASH_MS;
      const seconds = Math.round((gap / 1000) * 10) / 10;
      void this.d.report({ kind: 'HANG', handled: true, fatal: false, exceptionType: 'Hang', message: `The main loop stopped for ${seconds} s`, frames: [], level: null, position: null }).catch(() => undefined);
    }
    if (now - this.launch.beatAt >= BEAT_MS) void this.beat().catch(() => undefined);
    // A launch seen alive at the start has had its time: it is judged again, once, before the loop memory is cleared.
    if (this.recheckAt && now >= this.recheckAt) {
      this.recheckAt = 0;
      void this.judgeEarlier(true).catch(() => undefined);
    }
    // Past its first seconds this launch is no early end: earlier early ends no longer make a loop.
    if (!this.loopCleared && !this.recheckAt && now - this.launch.startedAt > EARLY_MS) {
      this.loopCleared = true;
      void this.d.store.delete(this.loopKey).catch(() => undefined);
    }
  }

  private async beat(): Promise<void> {
    const heap = heapNow();
    Object.assign(this.launch, {
      owner: this.d.owner(),
      sessionId: this.d.sessionId(),
      beatAt: Date.now(),
      foreground: this.foreground,
      heap: heap?.share ?? null,
      usedMb: heap?.usedMb ?? null,
      availableMb: heap?.availableMb ?? null,
    });
    await this.d.store.set(`${this.launchPrefix}${this.launch.id}`, this.launch);
  }

  /** Earlier launches that are over: a crash told, an out-of-memory end reported, a crash loop noticed. */
  private async judgeEarlier(late = false): Promise<void> {
    await withLock(`${this.launchPrefix}lock`, async () => {
      const keys = await this.d.store.keys(this.launchPrefix);
      const launches = (await Promise.all(keys.filter((k) => !k.endsWith(':lock')).map((k) => this.d.store.get<Launch>(k)))).filter((l): l is Launch => !!l && l.id !== this.launch.id);
      const earlier = (await this.d.store.get<{ ends: number[] }>(this.loopKey))?.ends ?? [];
      const judged = judgeLaunches(late ? launches.filter((l) => this.watching.has(l.id)) : launches, Date.now(), earlier);
      if (!late) {
        // A launch that was seen alive a moment ago may be a crash that has not aged enough yet (or another tab): it is judged again when its time is up.
        const alive = launches.filter((l) => !judged.dead.includes(l));
        this.watching = new Set(alive.map((l) => l.id));
        this.recheckAt = alive.length ? Math.max(...alive.map((l) => l.beatAt)) + DEAD_AFTER_MS + 1000 : 0;
      }
      let reportId: string | null = null;
      for (const l of judged.oom) {
        if (!this.d.allowed()) break;
        reportId = await this.reportOom(l, late);
      }
      // A player whose launch ended in front of them hears of its fix too (an out-of-memory report, the engine's crash reporter, a dump).
      for (const l of judged.crashed) await this.d.keepFixedRecord(l.owner === ANONYMOUS ? null : l.owner);
      for (const l of judged.dead) await this.d.store.delete(`${this.launchPrefix}${l.id}`);
      if (judged.ends.length) await this.d.store.set(this.loopKey, { ends: judged.ends });
      else await this.d.store.delete(this.loopKey);
      const last = judged.crashed.at(-1);
      if (last) {
        const told: CrashedLastTime = { at: new Date(last.beatAt).toISOString(), build: last.build, reportId: judged.oom.includes(last) ? reportId : null, crashLoop: judged.crashLoop, subject: last.owner === ANONYMOUS ? null : last.owner, sessionId: last.sessionId, late };
        // A crash known at the start stays what `crashedLastTime` says: a later one is told to the listeners only.
        if (!late || !this.lastTime) this.lastTime = told;
        for (const listener of this.listeners) this.tell(listener, told);
      }
    });
  }

  /** The report of a launch that ended with its memory at its limit; returns its id. */
  private async reportOom(l: Launch, late: boolean): Promise<string> {
    const id = uuidV4();
    const body = crashBody({
      reportId: id,
      kind: 'OOM',
      handled: false,
      fatal: true,
      exceptionType: 'OutOfMemory',
      message: 'The page ended with its memory at its limit',
      frames: [],
      opts: { ...this.d.opts, build: l.build },
      sessionId: l.sessionId,
      occurredAt: new Date(l.beatAt).toISOString(),
      memory: { ...(l.usedMb !== null ? { usedMb: l.usedMb } : {}), ...(l.availableMb !== null ? { availableMb: l.availableMb } : {}), lowMemory: true },
      statsOn: false,
      level: null,
      position: null,
      breadcrumbs: [],
      log: '',
    });
    // Nobody played in a launch judged at the start: its report goes to the first player. Judged later, someone may play already, and the queue of no one is not moved again.
    await this.d.keepReport(late && l.owner === ANONYMOUS ? this.d.owner() : l.owner, { reportId: id, madeAt: Date.now(), body, screenshot: null, replay: null, crashId: null, wants: null });
    return id;
  }

  /** How the last launch ended, when it ended without closing in front of the player; told to a listener added later too. */
  crashedLastTime(): CrashedLastTime | null {
    return this.lastTime;
  }

  /**
   * Told at once when the last launch ended so (the SDK reads it while it starts). A launch that was still seen alive
   * when this one started (a relaunch within 30 seconds of the crash) is judged again once its time is up, and told then
   * with `late: true`: the moment to ask the player or to start in a safe mode has passed.
   */
  onCrashedLastTime(listener: (crash: CrashedLastTime) => void): void {
    this.listeners.push(listener);
    if (this.lastTime) this.tell(listener, this.lastTime);
  }

  private tell(listener: (crash: CrashedLastTime) => void, crash: CrashedLastTime): void {
    try {
      listener(crash);
    } catch {
      // the app's listener
    }
  }
}
