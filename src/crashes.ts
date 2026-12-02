import type { Api } from './api.js';
import type { ResolvedOptions } from './config.js';
import { KrtuworksError, WAITING_BACKOFF_MS, isKrtuworksError } from './errors.js';
import { ANON, type EventPosition, type WireEvent } from './events.js';
import { base64, uuidV4 } from './ids.js';
import { withLock } from './locks.js';
import type { KrtuStore } from './store.js';

/** EXCEPTION: an error thrown; HANG: the main loop stopped; OOM: the page ran out of memory. */
export type CrashKind = 'EXCEPTION' | 'NATIVE' | 'HANG' | 'OOM' | 'ASSERT';

export interface CrashFrame {
  function?: string;
  file?: string;
  line?: number;
  column?: number;
  inApp?: boolean;
}

/** The studio's crash settings, from the remote config. */
export interface CrashSettings {
  media: boolean;
  framesPerSecond: number;
  hangSeconds: number;
}

export interface CrashReportInput {
  /** true when the game caught it and played on (reportCrash); the SDK's own handlers send false. */
  handled?: boolean;
  /** The level in play when not given. */
  level?: string;
  position?: EventPosition;
}

/** A crash issue as its player sees it: whether it is fixed, and in which build. */
export interface CrashIssueView {
  id: string;
  title: string;
  /** NEW, INVESTIGATING, RESOLVED or IGNORED. */
  status: string;
  fixedIn: string | null;
  fixedAt: string | null;
  lastReportedAt: string;
}

export interface CrashFlushResult {
  sent: number;
  /** Reports or their pictures the server refused for good; they are not sent again. */
  dropped: Array<{ reportId: string; code: string; part: 'report' | 'screenshot' | 'replay' }>;
  stoppedBy?: string;
}

/** The last launch of this app on this device ended without closing, in front of the player. */
export interface CrashedLastTime {
  /** When it was last seen alive. */
  at: string;
  build: string;
  /** The report sent for it (an out-of-memory end), if any. */
  reportId: string | null;
  /** Two launches in a row ended so within their first 30 seconds: the game may start in a safe mode. */
  crashLoop: boolean;
  /** The player of that launch, or null when nobody was playing. */
  subject: string | null;
  /** That launch's session, when it had one: a "What happened?" answer names it. */
  sessionId: string | null;
}

interface Picture {
  bytes: Uint8Array;
  type: string;
}

interface ReplayFrame {
  at: string;
  image: string;
}

/** A frame in the ring, with the player it was taken for: a report carries only its own player's frames. */
interface RingFrame extends ReplayFrame {
  owner: string;
  /** When it was taken (ms): the ring keeps the last seconds, not the last frames. */
  takenMs: number;
}

/** A frame of the last 15 seconds before `now`: after minutes in the background the ring holds no frames of the crash. */
export function frameFresh(takenMs: number, now: number): boolean {
  return takenMs > now - REPLAY_SECONDS * 1000 && takenMs <= now;
}

interface Waiting {
  reportId: string;
  madeAt: number;
  /** Frozen when made: the same reportId always carries the same body. */
  body: Record<string, unknown>;
  screenshot: Picture | null;
  replay: ReplayFrame[] | null;
  /** The server's id once the report is in (the pictures follow it), and what it asked for. */
  crashId: string | null;
  wants: { screenshot: boolean; replay: boolean } | null;
}

interface Launch {
  id: string;
  owner: string;
  build: string;
  sessionId: string | null;
  startedAt: number;
  beatAt: number;
  /** In front of the player at the last beat (a page in the background may be closed by the system). */
  foreground: boolean;
  /** The JavaScript heap's share of its limit at the last beat (Chromium only). */
  heap: number | null;
  usedMb: number | null;
  availableMb: number | null;
}

interface FixedState {
  told: string[];
}

const MAX_WAITING = 50;
const MAX_PER_LAUNCH = 50;
const SAME_CRASH_MS = 60_000;
const MAX_FRAMES = 100;
const FRAMES_BYTES = 80_000;
const MAX_MESSAGE = 2000;
const BREADCRUMBS = 100;
const BREADCRUMB_DATA_CHARS = 1000;
const BREADCRUMBS_BYTES = 60_000;
const LOG_CHARS = 65_536;
const LOG_BYTES = 60_000;
const LOG_LINE = 1000;
const RETRY_MS = 60_000;
const BEAT_MS = 5_000;
/** A launch not seen for this long is over. */
const DEAD_AFTER_MS = 30_000;
/** A launch that ends within this is an early end; two in a row are a crash loop. */
const EARLY_MS = 30_000;
const LOOP_WINDOW_MS = 10 * 60_000;
const OOM_HEAP_SHARE = 0.9;
const REPLAY_SECONDS = 15;
const REPLAY_EDGE = 640;
const SCREENSHOT_EDGE = 1920;
const MAX_REPLAY_FRAME = 512 * 1024;
const MAX_SCREENSHOT = 5 * 1024 * 1024;
const TOLD_KEPT = 200;

const REPORT_REFUSED = new Set([400, 413]);
const REPORT_REFUSED_CODES = new Set(['report_id_reused']);
const FILE_REFUSED = new Set([400, 404, 409, 411, 413, 415]);
const FILE_TRANSIENT_CODES = new Set(['app_transferring', 'account_merging']);

const encoder = new TextEncoder();
const bytesOf = (value: unknown): number => encoder.encode(JSON.stringify(value)).length;
const clip = (s: string, n: number): string => (s.length > n ? s.slice(0, n) : s);

const V8_LINE = /^\s*at (?:(.+?) \()?(.+?):(\d+):(\d+)\)?\s*$/;
const GECKO_LINE = /^\s*(.*?)@(.+?):(\d+):(\d+)\s*$/;

/**
 * A JavaScript stack, top first: V8 (`at fn (file:line:col)`) and Gecko/WebKit (`fn@file:line:col`).
 * A frame is the game's own when its file is on the page's own origin (or, outside a browser, not in
 * node_modules and not Node's own); lines that name no place are left out.
 */
export function parseStack(stack: string | undefined, origin: string | null): CrashFrame[] {
  if (!stack) return [];
  const frames: CrashFrame[] = [];
  for (const raw of stack.split('\n')) {
    const m = V8_LINE.exec(raw) ?? (raw.includes('@') ? GECKO_LINE.exec(raw) : null);
    if (!m) continue;
    let file = m[2];
    // V8 names an eval's place inside its caller's: the outer file is the one that ran.
    const evalAt = /\((.+?):\d+:\d+\)/.exec(file);
    if (file.startsWith('eval at') && evalAt) file = evalAt[1];
    const fn = (m[1] ?? '').replace(/^async /, '').trim();
    const inApp = origin ? file.startsWith(origin) && !file.includes('/node_modules/') : !file.startsWith('node:') && !file.includes('node_modules') && !file.startsWith('internal/');
    frames.push({
      ...(fn ? { function: clip(fn, 500) } : {}),
      file: clip(file, 500),
      line: Number(m[3]),
      column: Number(m[4]),
      inApp,
    });
    if (frames.length >= MAX_FRAMES) break;
  }
  return frames;
}

/** What a thrown value says about itself: its type, message and frames. */
export function describeThrown(value: unknown, origin: string | null): { exceptionType: string; message: string | null; frames: CrashFrame[] } {
  if (value instanceof Error || (value && typeof value === 'object' && 'message' in value && 'stack' in value)) {
    const e = value as Error;
    const type = typeof e.name === 'string' && e.name ? e.name : (e.constructor?.name ?? 'Error');
    return { exceptionType: clip(type, 200), message: typeof e.message === 'string' && e.message ? clip(e.message, MAX_MESSAGE) : null, frames: parseStack(e.stack, origin) };
  }
  let message: string;
  try {
    message = typeof value === 'string' ? value : JSON.stringify(value) ?? String(value);
  } catch {
    message = String(value);
  }
  return { exceptionType: 'NonErrorThrown', message: message ? clip(message, MAX_MESSAGE) : null, frames: [] };
}

/** The newest that fit: drops from the front until under `bytes`. */
function fitNewest<T>(items: T[], bytes: number): T[] {
  let kept = items;
  while (kept.length && bytesOf(kept) > bytes) kept = kept.slice(1);
  return kept;
}

/** The top frames that fit: drops from the bottom. */
function fitTop(frames: CrashFrame[]): CrashFrame[] {
  let kept = frames.slice(0, MAX_FRAMES);
  while (kept.length && bytesOf(kept) > FRAMES_BYTES) kept = kept.slice(0, -1);
  return kept;
}

function fitLog(log: string): string {
  let kept = log.length > LOG_CHARS ? log.slice(log.length - LOG_CHARS) : log;
  // Measured as the body carries it: escapes (a NUL is six bytes) count.
  while (kept && bytesOf(kept) > LOG_BYTES) {
    const cut = kept.indexOf('\n');
    kept = cut < 0 ? '' : kept.slice(cut + 1);
  }
  return kept;
}

/**
 * The body of a crash report. The crash itself (kind, type, message, frames, device, memory, build)
 * always goes; what the player did and where (level, position, the last events and log lines) only
 * while their statistics are on.
 */
export function crashBody(input: {
  reportId: string;
  kind: CrashKind;
  handled: boolean;
  fatal: boolean;
  exceptionType: string | null;
  message: string | null;
  frames: CrashFrame[];
  opts: Pick<ResolvedOptions, 'platform' | 'build' | 'device' | 'locale'>;
  sessionId: string | null;
  occurredAt: string;
  memory: { usedMb?: number; availableMb?: number; lowMemory?: boolean } | null;
  statsOn: boolean;
  level: string | null;
  position: EventPosition | null;
  breadcrumbs: Record<string, unknown>[];
  log: string;
}): Record<string, unknown> {
  const device = input.opts.device ? Object.fromEntries(Object.entries(input.opts.device).filter(([, v]) => v !== undefined && v !== null)) : null;
  const frames = fitTop(input.frames);
  const breadcrumbs = input.statsOn ? fitNewest(input.breadcrumbs.slice(-BREADCRUMBS), BREADCRUMBS_BYTES) : [];
  const log = input.statsOn ? fitLog(input.log) : '';
  const level = input.statsOn && input.level ? clip(input.level.trim(), 200) : null;
  const p = input.statsOn ? input.position : null;
  const position = p && typeof p.area === 'string' && p.area && p.area.length <= 100 && Number.isFinite(p.x) && Number.isFinite(p.y)
    ? { area: p.area, x: p.x, y: p.y, ...(p.z !== undefined && Number.isFinite(p.z) ? { z: p.z } : {}) }
    : null;
  const memory = input.memory ? Object.fromEntries(Object.entries(input.memory).filter(([, v]) => v !== undefined && v !== null)) : null;
  const exceptionType = input.exceptionType ? clip(input.exceptionType, 200) : null;
  const message = input.message ? clip(input.message, MAX_MESSAGE) : null;
  return {
    reportId: input.reportId,
    kind: input.kind,
    handled: input.handled,
    fatal: input.fatal,
    ...(exceptionType ? { exceptionType } : {}),
    // An exception that names nothing at all is still a crash: the server needs one of them.
    ...(message ? { message } : !exceptionType && !frames.length && input.kind === 'EXCEPTION' ? { message: 'Unknown error' } : {}),
    ...(frames.length ? { frames } : {}),
    platform: input.opts.platform,
    build: input.opts.build,
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    occurredAt: input.occurredAt,
    ...(device && Object.keys(device).length ? { device } : {}),
    ...(memory && Object.keys(memory).length ? { memory } : {}),
    ...(input.opts.locale ? { locale: input.opts.locale } : {}),
    ...(level ? { level } : {}),
    ...(position ? { position } : {}),
    ...(breadcrumbs.length ? { breadcrumbs } : {}),
    ...(log ? { log } : {}),
  };
}

/** The issues fixed since the last look; the first look of a player on this device only learns what was already fixed. */
export function newlyFixedIssues(issues: CrashIssueView[], state: FixedState | undefined): { fixed: CrashIssueView[]; state: FixedState } {
  const fixedIds = issues.filter((i) => i.status === 'RESOLVED').map((i) => i.id);
  if (!state) return { fixed: [], state: { told: fixedIds.slice(0, TOLD_KEPT) } };
  const told = new Set(state.told);
  const fixed = issues.filter((i) => i.status === 'RESOLVED' && !told.has(i.id));
  return { fixed, state: { told: [...new Set([...fixedIds, ...state.told])].slice(0, TOLD_KEPT) } };
}

/**
 * Launches of earlier runs that are over (not seen for DEAD_AFTER_MS): which ended in front of the
 * player without closing, which of those were out of memory (the heap near its limit at the last
 * beat), and whether the last two such ends came within their first seconds (a crash loop).
 */
export function judgeLaunches(launches: Launch[], now: number, earlierEnds: number[]): { dead: Launch[]; crashed: Launch[]; oom: Launch[]; ends: number[]; crashLoop: boolean } {
  const dead = launches.filter((l) => now - l.beatAt > DEAD_AFTER_MS).sort((a, b) => a.beatAt - b.beatAt);
  const crashed = dead.filter((l) => l.foreground);
  const oom = crashed.filter((l) => l.heap !== null && l.heap >= OOM_HEAP_SHARE);
  let ends = earlierEnds.filter((t) => now - t < LOOP_WINDOW_MS);
  for (const l of crashed) ends = l.beatAt - l.startedAt < EARLY_MS ? [...ends, l.beatAt] : [];
  return { dead, crashed, oom, ends: ends.slice(-5), crashLoop: ends.length >= 2 };
}

/** The current heap use, where the browser tells it (Chromium). */
function heapNow(): { usedMb: number; availableMb: number; share: number } | null {
  const m = (globalThis.performance as unknown as { memory?: { usedJSHeapSize?: number; jsHeapSizeLimit?: number } } | undefined)?.memory;
  if (!m || typeof m.usedJSHeapSize !== 'number' || typeof m.jsHeapSizeLimit !== 'number' || m.jsHeapSizeLimit <= 0) return null;
  return { usedMb: Math.round(m.usedJSHeapSize / 1048576), availableMb: Math.max(0, Math.round((m.jsHeapSizeLimit - m.usedJSHeapSize) / 1048576)), share: m.usedJSHeapSize / m.jsHeapSizeLimit };
}

type CanvasSource = HTMLCanvasElement | OffscreenCanvas;

/** The game's canvas scaled to fit `edge`, as WebP (JPEG where the browser cannot write WebP). */
export async function pictureOf(source: CanvasSource, edge: number, quality: number): Promise<Picture | null> {
  const width = source.width;
  const height = source.height;
  if (!width || !height) return null;
  const scale = Math.min(1, edge / Math.max(width, height));
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  const canvas: CanvasSource =
    typeof OffscreenCanvas === 'function' ? new OffscreenCanvas(w, h) : Object.assign(document.createElement('canvas'), { width: w, height: h });
  const ctx = canvas.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
  if (!ctx) return null;
  ctx.drawImage(source as CanvasImageSource, 0, 0, w, h);
  const blobOf = async (type: string): Promise<Blob | null> =>
    'convertToBlob' in canvas
      ? canvas.convertToBlob({ type, quality }).catch(() => null)
      : new Promise<Blob | null>((resolve) => (canvas as HTMLCanvasElement).toBlob(resolve, type, quality));
  let blob = await blobOf('image/webp');
  if (!blob || blob.type !== 'image/webp') blob = await blobOf('image/jpeg');
  if (!blob) return null;
  return { bytes: new Uint8Array(await blob.arrayBuffer()), type: blob.type };
}

/**
 * Crash reports: errors the page did not catch (and the ones the game reports), hangs of the main
 * loop, and launches that ended in front of the player without closing (out of memory when the heap
 * was at its limit). A report is kept on the device first and sent when it can be, its picture and
 * frame sequence right after it when the server asks for them. The server always takes the crash
 * itself; what the player did and where, the picture and the frames only while their statistics are on.
 */
export class CrashReports {
  private readonly breadcrumbs: Array<{ owner: string; entry: Record<string, unknown> }> = [];
  private logLines: Array<{ owner: string; line: string }> = [];
  private logChars = 0;
  private replay: RingFrame[] = [];
  private replayTimer: ReturnType<typeof setInterval> | null = null;
  private replayEvery = 0;
  private capturing = false;
  private readonly seen = new Map<string, number>();
  private madeThisLaunch = 0;
  private readonly waitUntil = new Map<string, number>();
  private readonly fixedListeners = new Set<(issue: CrashIssueView) => void>();
  private lastTime: CrashedLastTime | null = null;
  private readonly launch: Launch;
  private beatTimer: ReturnType<typeof setInterval> | null = null;
  private lastTick = 0;
  private foreground = true;
  private hungUntil = 0;
  private loopCleared = false;
  private detachHandlers: Array<() => void> = [];

  constructor(
    private readonly opts: ResolvedOptions,
    private readonly store: KrtuStore,
    private readonly api: Api,
    private readonly owner: () => string,
    /** Counts every change of player: equal before and after a wait, no one else played meanwhile (A to B and back to A included). */
    private readonly turn: () => number,
    private readonly subject: () => string | null,
    private readonly sessionId: () => string | null,
    /** The crash module is on and the build is not switched off. */
    private readonly allowed: () => boolean,
    /** The player's statistics are on and the build's telemetry is not switched off. */
    private readonly statsOn: () => boolean,
    private readonly settings: () => CrashSettings,
    private readonly level: () => string | null,
  ) {
    const now = Date.now();
    this.launch = { id: uuidV4(), owner: owner(), build: opts.build, sessionId: null, startedAt: now, beatAt: now, foreground: true, heap: null, usedMb: null, availableMb: null };
  }

  private prefix(owner: string): string {
    return `krtu:${this.opts.clientId}:crashes:${owner}:`;
  }

  private get launchPrefix(): string {
    return `krtu:${this.opts.clientId}:launch:`;
  }

  private get loopKey(): string {
    return `krtu:${this.opts.clientId}:crashLoop`;
  }

  private fixedKey(subject: string): string {
    return `krtu:${this.opts.clientId}:crashesFixed:${subject}`;
  }

  private origin(): string | null {
    return typeof location !== 'undefined' && location.origin && location.origin !== 'null' ? location.origin : null;
  }

  // ── Starting and stopping ────────────────────────────────────────────────

  /**
   * Reads how earlier launches ended, then starts this launch's beat, the hang watch and (unless the
   * game turned them off) the page's handlers for uncaught errors.
   */
  async start(): Promise<void> {
    await this.judgeEarlierLaunches().catch(() => undefined);
    await this.beat().catch(() => undefined);
    this.lastTick = Date.now();
    this.beatTimer = setInterval(() => this.tick(), 1000);
    (this.beatTimer as { unref?: () => void }).unref?.();
    if (this.opts.captureCrashes) this.attachHandlers();
    this.applySettings();
  }

  /** The launch closed cleanly (the page went away, the game shut the SDK down): no crash to tell next time. */
  async end(): Promise<void> {
    for (const detach of this.detachHandlers) detach();
    this.detachHandlers = [];
    if (this.beatTimer) clearInterval(this.beatTimer);
    this.beatTimer = null;
    this.stopReplay();
    await this.store.delete(`${this.launchPrefix}${this.launch.id}`);
    await this.store.delete(this.loopKey);
  }

  /** The page is in front of the player or not; a page in the background is neither watched for hangs nor counted as crashed when it is closed. */
  setForeground(foreground: boolean): void {
    this.foreground = foreground;
    this.lastTick = Date.now();
    void this.beat().catch(() => undefined);
  }

  /** Errors the page did not catch. Outside a browser the process may end before a report is kept: the game calls reportCrash itself. */
  private attachHandlers(): void {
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

  // ── What the next report carries ─────────────────────────────────────────

  /** An event the SDK kept: the next report's breadcrumbs. */
  noteEvent(event: WireEvent): void {
    const entry: Record<string, unknown> = { at: event.createdAt, type: event.type };
    if (event.data && JSON.stringify(event.data).length <= BREADCRUMB_DATA_CHARS) entry.data = event.data;
    this.breadcrumbs.push({ owner: this.owner(), entry });
    if (this.breadcrumbs.length > BREADCRUMBS) this.breadcrumbs.shift();
  }

  log(message: string): void {
    const line = `${new Date().toISOString()} ${String(message).slice(0, LOG_LINE)}`;
    this.logLines.push({ owner: this.owner(), line });
    this.logChars += line.length + 1;
    while (this.logChars > LOG_CHARS && this.logLines.length) this.logChars -= this.logLines.shift()!.line.length + 1;
  }

  /** The studio's settings changed (or the player's statistics): the frame sequence follows them. */
  applySettings(): void {
    const s = this.settings();
    const want = this.opts.crashCanvas && this.allowed() && this.statsOn() && s.media ? Math.round(1000 / s.framesPerSecond) : 0;
    if (want === this.replayEvery) return;
    this.stopReplay();
    this.replayEvery = want;
    if (!want) return;
    this.replayTimer = setInterval(() => void this.takeReplayFrame().catch(() => undefined), want);
    (this.replayTimer as { unref?: () => void }).unref?.();
  }

  private stopReplay(): void {
    if (this.replayTimer) clearInterval(this.replayTimer);
    this.replayTimer = null;
    this.replayEvery = 0;
    this.replay = [];
  }

  /** One small frame of the game's canvas, taken right after the game drew it, into the ring of the last 15 seconds. */
  private async takeReplayFrame(): Promise<void> {
    if (this.capturing || !this.foreground) return;
    const source = this.opts.crashCanvas?.();
    if (!source) return;
    this.capturing = true;
    // The frame is the player's who plays as it is taken; when anyone else played while it was made (A to B
    // and back to A included), the canvas may have shown them and the frame is dropped.
    const owner = this.owner();
    const turn = this.turn();
    try {
      await nextFrame();
      // The frame's time is when the canvas is copied (pictureOf draws it before its first wait), not when the
      // encoding ends: an encoding that finishes after time in the background is of then, and too old.
      const takenMs = Date.now();
      const picture = await pictureOf(source, REPLAY_EDGE, 0.6);
      if (!picture || picture.bytes.length > MAX_REPLAY_FRAME || !this.replayEvery || this.owner() !== owner || this.turn() !== turn) return;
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

  // ── Making a report ──────────────────────────────────────────────────────

  /** An error the page did not catch, or one the game reports: one report, at most once a minute for the same crash. */
  async capture(thrown: unknown, input: CrashReportInput & { fatal?: boolean }, kind: CrashKind = 'EXCEPTION'): Promise<{ reportId: string } | null> {
    if (!this.allowed()) return null;
    const { exceptionType, message, frames } = describeThrown(thrown, this.origin());
    return this.make({ kind, handled: input.handled ?? false, fatal: input.fatal ?? false, exceptionType, message, frames, level: input.level ?? null, position: input.position ?? null });
  }

  private async make(r: {
    kind: CrashKind;
    handled: boolean;
    fatal: boolean;
    exceptionType: string | null;
    message: string | null;
    frames: CrashFrame[];
    level: string | null;
    position: EventPosition | null;
  }): Promise<{ reportId: string } | null> {
    const now = Date.now();
    const top = r.frames.find((f) => f.inApp) ?? r.frames[0];
    const same = `${r.kind}|${r.exceptionType}|${r.message}|${top?.file}:${top?.line}`;
    if ((this.seen.get(same) ?? 0) > now || this.madeThisLaunch >= MAX_PER_LAUNCH) return null;
    this.seen.set(same, now + SAME_CRASH_MS);
    // Everything the report says of the moment is read now, before any wait: a player who signs in
    // meanwhile lends it nothing (their session, level, choice or frames).
    const owner = this.owner();
    const subject = this.subject();
    const statsOn = this.statsOn();
    const media = statsOn && this.settings().media && !!this.opts.crashCanvas;
    const heap = heapNow();
    const sessionId = this.sessionId();
    const level = r.level ?? this.level();
    const own = <T extends { owner: string }>(items: T[]) => items.filter((i) => i.owner === owner);
    const crumbs = own(this.breadcrumbs).map((b) => b.entry);
    const log = own(this.logLines).map((l) => l.line).join('\n');
    const ownFrames = media ? own(this.replay).filter((f) => frameFresh(f.takenMs, now)).map((f) => ({ at: f.at, image: f.image })) : [];
    const source = media && r.kind !== 'OOM' ? this.opts.crashCanvas?.() : null;
    // The picture is drawn from the canvas as it is now (the copy is made before the first wait).
    const shot = source ? pictureOf(source, SCREENSHOT_EDGE, 0.8).catch(() => null) : Promise.resolve(null);
    if ((await this.store.keys(this.prefix(owner))).length >= MAX_WAITING) return null;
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
      opts: this.opts,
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
    await this.store.set(`${this.prefix(owner)}${reportId}`, waiting);
    await this.keepFixedRecord(subject);
    return { reportId };
  }

  /** This device keeps a record of the player's fixes once a crash of theirs is known here (a report made, an end seen): its fixes are then told. */
  private async keepFixedRecord(subject: string | null): Promise<void> {
    if (subject && !(await this.store.get(this.fixedKey(subject)))) await this.store.set(this.fixedKey(subject), { told: [] } satisfies FixedState);
  }

  // ── Hangs and launches ───────────────────────────────────────────────────

  private tick(): void {
    const now = Date.now();
    const gap = now - this.lastTick - 1000;
    this.lastTick = now;
    const hang = this.settings().hangSeconds * 1000;
    if (this.foreground && gap >= hang && now > this.hungUntil && this.allowed()) {
      this.hungUntil = now + SAME_CRASH_MS;
      const seconds = Math.round((gap / 1000) * 10) / 10;
      void this.make({ kind: 'HANG', handled: true, fatal: false, exceptionType: 'Hang', message: `The main loop stopped for ${seconds} s`, frames: [], level: null, position: null }).catch(() => undefined);
    }
    if (now - this.launch.beatAt >= BEAT_MS) void this.beat().catch(() => undefined);
    // Past its first seconds this launch is no early end: earlier early ends no longer make a loop.
    if (!this.loopCleared && now - this.launch.startedAt > EARLY_MS) {
      this.loopCleared = true;
      void this.store.delete(this.loopKey).catch(() => undefined);
    }
  }

  private async beat(): Promise<void> {
    const heap = heapNow();
    Object.assign(this.launch, {
      owner: this.owner(),
      sessionId: this.sessionId(),
      beatAt: Date.now(),
      foreground: this.foreground,
      heap: heap?.share ?? null,
      usedMb: heap?.usedMb ?? null,
      availableMb: heap?.availableMb ?? null,
    });
    await this.store.set(`${this.launchPrefix}${this.launch.id}`, this.launch);
  }

  /** Earlier launches that are over: a crash told, an out-of-memory end reported, a crash loop noticed. */
  private async judgeEarlierLaunches(): Promise<void> {
    await withLock(`${this.launchPrefix}lock`, async () => {
      const keys = await this.store.keys(this.launchPrefix);
      const launches = (await Promise.all(keys.filter((k) => !k.endsWith(':lock')).map((k) => this.store.get<Launch>(k)))).filter((l): l is Launch => !!l && l.id !== this.launch.id);
      const earlier = (await this.store.get<{ ends: number[] }>(this.loopKey))?.ends ?? [];
      const judged = judgeLaunches(launches, Date.now(), earlier);
      let reportId: string | null = null;
      for (const l of judged.oom) {
        if (!this.allowed()) break;
        const id = uuidV4();
        const body = crashBody({
          reportId: id,
          kind: 'OOM',
          handled: false,
          fatal: true,
          exceptionType: 'OutOfMemory',
          message: 'The page ended with its memory at its limit',
          frames: [],
          opts: { ...this.opts, build: l.build },
          sessionId: l.sessionId,
          occurredAt: new Date(l.beatAt).toISOString(),
          memory: { ...(l.usedMb !== null ? { usedMb: l.usedMb } : {}), ...(l.availableMb !== null ? { availableMb: l.availableMb } : {}), lowMemory: true },
          statsOn: false,
          level: null,
          position: null,
          breadcrumbs: [],
          log: '',
        });
        await this.store.set(`${this.prefix(l.owner)}${id}`, { reportId: id, madeAt: Date.now(), body, screenshot: null, replay: null, crashId: null, wants: null } satisfies Waiting);
        reportId = id;
      }
      // A player whose launch ended in front of them hears of its fix too (an out-of-memory report, the engine's crash reporter, a dump).
      for (const l of judged.crashed) await this.keepFixedRecord(l.owner === ANON ? null : l.owner);
      for (const l of judged.dead) await this.store.delete(`${this.launchPrefix}${l.id}`);
      if (judged.ends.length) await this.store.set(this.loopKey, { ends: judged.ends });
      else await this.store.delete(this.loopKey);
      const last = judged.crashed.at(-1);
      if (last) this.lastTime = { at: new Date(last.beatAt).toISOString(), build: last.build, reportId: judged.oom.includes(last) ? reportId : null, crashLoop: judged.crashLoop, subject: last.owner === ANON ? null : last.owner, sessionId: last.sessionId };
    });
  }

  /** How the last launch ended, when it ended without closing in front of the player; told to a listener added later too. */
  crashedLastTime(): CrashedLastTime | null {
    return this.lastTime;
  }

  /** Told at once when the last launch ended so (the SDK reads it while it starts), never later. */
  onCrashedLastTime(listener: (crash: CrashedLastTime) => void): void {
    if (!this.lastTime) return;
    try {
      listener(this.lastTime);
    } catch {
      // the app's listener
    }
  }

  // ── Sending ──────────────────────────────────────────────────────────────

  async waiting(): Promise<number> {
    return (await this.store.keys(this.prefix(this.owner()))).length;
  }

  /** Hands one owner's waiting reports and history to another (the anonymous queue to the first player, a confirmed merge). */
  async move(from: string, to: string): Promise<void> {
    if (from === to) return;
    for (const item of [...this.breadcrumbs, ...this.logLines]) if (item.owner === from) item.owner = to;
    for (const key of await this.store.keys(this.prefix(from))) {
      const w = await this.store.get<Waiting>(key);
      if (w) await this.store.set(`${this.prefix(to)}${w.reportId}`, w);
      await this.store.delete(key);
    }
  }

  async drop(owner: string): Promise<void> {
    for (const key of await this.store.keys(this.prefix(owner))) await this.store.delete(key);
    await this.store.delete(this.fixedKey(owner));
  }

  async flush(now = Date.now()): Promise<CrashFlushResult> {
    const result: CrashFlushResult = { sent: 0, dropped: [] };
    const subject = this.subject();
    if (!subject) return result;
    const keys = await this.store.keys(this.prefix(subject));
    const queue = (await Promise.all(keys.map(async (k) => ({ key: k, w: await this.store.get<Waiting>(k) }))))
      .filter((e): e is { key: string; w: Waiting } => !!e.w)
      .sort((a, b) => a.w.madeAt - b.w.madeAt);
    const ids = new Set(queue.map((e) => e.w.reportId));
    for (const id of this.waitUntil.keys()) if (!ids.has(id)) this.waitUntil.delete(id);
    for (const { key, w } of queue) {
      if ((this.waitUntil.get(w.reportId) ?? 0) > now) continue;
      try {
        if (!w.crashId) {
          const answer = await this.api.player('/v1/me/crashes', { method: 'POST', json: w.body, owner: subject });
          const report = answer.json?.report as { id?: unknown; wants?: { screenshot?: unknown; replay?: unknown } } | undefined;
          if (typeof report?.id !== 'string') throw new KrtuworksError('invalid_answer', 'The server answered without the report.');
          w.crashId = report.id;
          w.wants = { screenshot: report.wants?.screenshot === true, replay: report.wants?.replay === true };
          if ((w.screenshot && w.wants.screenshot) || (w.replay && w.wants.replay)) await this.store.set(key, w);
        }
        if (w.screenshot && w.wants?.screenshot) {
          await this.sendFile(w, 'screenshot', subject, result);
          w.screenshot = null;
          if (w.replay && w.wants.replay) await this.store.set(key, w);
        }
        if (w.replay && w.wants?.replay) await this.sendFile(w, 'replay', subject, result);
        await this.store.delete(key);
        this.waitUntil.delete(w.reportId);
        result.sent += 1;
      } catch (err) {
        const e = isKrtuworksError(err) ? err : new KrtuworksError('network_error', String(err));
        if (!e.authLayer && !w.crashId && (REPORT_REFUSED.has(e.status) || REPORT_REFUSED_CODES.has(e.code))) {
          await this.store.delete(key);
          result.dropped.push({ reportId: w.reportId, code: e.code, part: 'report' });
          continue;
        }
        if (e.code !== 'context_changed') this.waitUntil.set(w.reportId, now + (e.retryAfter !== null ? e.retryAfter * 1000 : e.waiting ? WAITING_BACKOFF_MS : RETRY_MS));
        return { ...result, stoppedBy: e.code };
      }
    }
    return result;
  }

  /** A picture the report asked for; one it already has is done, one refused for good is let go. */
  private async sendFile(w: Waiting, part: 'screenshot' | 'replay', owner: string, result: CrashFlushResult): Promise<void> {
    const path = `/v1/me/crashes/${encodeURIComponent(w.crashId!)}/${part}`;
    try {
      if (part === 'screenshot') {
        await this.api.player(path, { method: 'PUT', body: w.screenshot!.bytes as BodyInit, headers: { 'content-type': w.screenshot!.type }, owner });
      } else {
        await this.api.player(path, { method: 'PUT', json: { frames: w.replay!.map((f) => ({ at: f.at, image: f.image })) }, owner });
      }
    } catch (err) {
      if (!isKrtuworksError(err) || err.authLayer || err.keepsQueued || FILE_TRANSIENT_CODES.has(err.code) || !FILE_REFUSED.has(err.status)) throw err;
      if (err.code !== `${part}_exists`) result.dropped.push({ reportId: w.reportId, code: err.code, part });
    }
  }

  resetBackoff(): void {
    this.waitUntil.clear();
  }

  // ── Fixed ────────────────────────────────────────────────────────────────

  async mine(): Promise<CrashIssueView[]> {
    const subject = this.subject();
    const answer = await this.api.player('/v1/me/crashes');
    const issues = (answer.json?.issues ?? []) as CrashIssueView[];
    if (subject) await withLock(`${this.fixedKey(subject)}:lock`, () => this.tellFixed(subject, issues));
    if (this.subject() !== subject) throw new KrtuworksError('context_changed', 'The player changed while the crashes were read; they were dropped.');
    return issues;
  }

  /** At a player's arrival: only when this device keeps a record for them (they crashed here, or the app read their crashes). */
  async checkFixed(): Promise<void> {
    const subject = this.subject();
    if (subject && (await this.store.get(this.fixedKey(subject)))) await this.mine();
  }

  private async tellFixed(subject: string, issues: CrashIssueView[]): Promise<void> {
    const kept = await this.store.get<FixedState>(this.fixedKey(subject));
    if (this.subject() !== subject) return;
    const { fixed, state } = newlyFixedIssues(issues, kept);
    const untold = new Set(this.fixedListeners.size ? [] : fixed.map((i) => i.id));
    for (const issue of fixed) {
      for (const listener of this.fixedListeners) {
        try {
          listener(issue);
        } catch {
          // the app's listener
        }
      }
    }
    await this.store.set(this.fixedKey(subject), { told: state.told.filter((id) => !untold.has(id)) } satisfies FixedState);
  }

  onFixed(listener: (issue: CrashIssueView) => void): () => void {
    this.fixedListeners.add(listener);
    return () => this.fixedListeners.delete(listener);
  }
}

/** Waits until the game has drawn its next frame (where there are frames). */
function nextFrame(): Promise<void> {
  return typeof requestAnimationFrame === 'function' ? new Promise((resolve) => requestAnimationFrame(() => resolve())) : Promise.resolve();
}
