import type { ResolvedOptions } from '../config.js';
import {
  BREADCRUMBS,
  BREADCRUMBS_BYTES,
  FRAMES_BYTES,
  LOG_BYTES,
  LOG_CHARS,
  MAX_FRAMES,
  MAX_MESSAGE,
  REPLAY_SECONDS,
  type CrashFrame,
  type CrashKind,
  type Picture,
} from './model.js';
import type { EventPosition } from '../events.js';
import { clipTail, clipText } from '../text.js';

/** A frame of the last 15 seconds before `now`: after minutes in the background the ring holds no frames of the crash. */
export function frameFresh(takenMs: number, now: number): boolean {
  return takenMs > now - REPLAY_SECONDS * 1000 && takenMs <= now;
}

const encoder = new TextEncoder();
const bytesOf = (value: unknown): number => encoder.encode(JSON.stringify(value)).length;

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
      ...(fn ? { function: clipText(fn, 500) } : {}),
      file: clipText(file, 500),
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
    return { exceptionType: clipText(type, 200), message: typeof e.message === 'string' && e.message ? clipText(e.message, MAX_MESSAGE) : null, frames: parseStack(e.stack, origin) };
  }
  let message: string;
  try {
    message = typeof value === 'string' ? value : JSON.stringify(value) ?? String(value);
  } catch {
    message = String(value);
  }
  return { exceptionType: 'NonErrorThrown', message: message ? clipText(message, MAX_MESSAGE) : null, frames: [] };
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
  let kept = clipTail(log, LOG_CHARS);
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
  const level = input.statsOn && input.level ? clipText(input.level.trim(), 200) : null;
  const p = input.statsOn ? input.position : null;
  const position = p && typeof p.area === 'string' && p.area && p.area.length <= 100 && Number.isFinite(p.x) && Number.isFinite(p.y)
    ? { area: p.area, x: p.x, y: p.y, ...(p.z !== undefined && Number.isFinite(p.z) ? { z: p.z } : {}) }
    : null;
  const memory = input.memory ? Object.fromEntries(Object.entries(input.memory).filter(([, v]) => v !== undefined && v !== null)) : null;
  const exceptionType = input.exceptionType ? clipText(input.exceptionType, 200) : null;
  const message = input.message ? clipText(input.message, MAX_MESSAGE) : null;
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

/** The current heap use, where the browser tells it (Chromium). */
export function heapNow(): { usedMb: number; availableMb: number; share: number } | null {
  const m = (globalThis.performance as unknown as { memory?: { usedJSHeapSize?: number; jsHeapSizeLimit?: number } } | undefined)?.memory;
  if (!m || typeof m.usedJSHeapSize !== 'number' || typeof m.jsHeapSizeLimit !== 'number' || m.jsHeapSizeLimit <= 0) return null;
  return { usedMb: Math.round(m.usedJSHeapSize / 1048576), availableMb: Math.max(0, Math.round((m.jsHeapSizeLimit - m.usedJSHeapSize) / 1048576)), share: m.usedJSHeapSize / m.jsHeapSizeLimit };
}

export type CanvasSource = HTMLCanvasElement | OffscreenCanvas;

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

/** Waits until the game has drawn its next frame (where there are frames). */
export function nextFrame(): Promise<void> {
  return typeof requestAnimationFrame === 'function' ? new Promise((resolve) => requestAnimationFrame(() => resolve())) : Promise.resolve();
}
