import type { EventPosition } from '../events.js';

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
  /**
   * False when this was known as the launch started. True when it was judged some seconds into the run, because the
   * crashed launch was still seen alive (a relaunch within 30 seconds): its report and count are made, but the start has
   * passed, so the SDK asks nothing about it and the game should not interrupt play (no safe-mode restart).
   */
  late: boolean;
}

export interface Picture {
  bytes: Uint8Array;
  type: string;
}

export interface ReplayFrame {
  at: string;
  image: string;
}

/** A frame in the ring, with the player it was taken for: a report carries only its own player's frames. */
export interface RingFrame extends ReplayFrame {
  owner: string;
  /** When it was taken (ms): the ring keeps the last seconds, not the last frames. */
  takenMs: number;
}


export interface Waiting {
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

export interface Launch {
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

export interface FixedState {
  told: string[];
}

export const MAX_WAITING = 50;
export const MAX_PER_LAUNCH = 50;
export const SAME_CRASH_MS = 60_000;
export const MAX_FRAMES = 100;
export const FRAMES_BYTES = 80_000;
export const MAX_MESSAGE = 2000;
export const BREADCRUMBS = 100;
export const BREADCRUMB_DATA_CHARS = 1000;
export const BREADCRUMBS_BYTES = 60_000;
export const LOG_CHARS = 65_536;
export const LOG_BYTES = 60_000;
export const LOG_LINE = 1000;
export const RETRY_MS = 60_000;
export const BEAT_MS = 5_000;
/** A launch not seen for this long is over. */
export const DEAD_AFTER_MS = 30_000;
/** A launch that ends within this is an early end; two in a row are a crash loop. */
export const EARLY_MS = 30_000;
export const LOOP_WINDOW_MS = 10 * 60_000;
export const OOM_HEAP_SHARE = 0.9;
export const REPLAY_SECONDS = 15;
export const REPLAY_EDGE = 640;
export const SCREENSHOT_EDGE = 1920;
export const MAX_REPLAY_FRAME = 512 * 1024;
export const MAX_SCREENSHOT = 5 * 1024 * 1024;
export const TOLD_KEPT = 200;

export const REPORT_REFUSED = new Set([400, 413]);
export const REPORT_REFUSED_CODES = new Set(['report_id_reused']);
export const FILE_REFUSED = new Set([400, 404, 409, 411, 413, 415]);
export const FILE_TRANSIENT_CODES = new Set(['app_transferring', 'account_merging']);
