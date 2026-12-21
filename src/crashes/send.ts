import type { Api } from '../api.js';
import { KrtuworksError, WAITING_BACKOFF_MS, isKrtuworksError } from '../errors.js';
import { FILE_REFUSED, FILE_TRANSIENT_CODES, REPORT_REFUSED, REPORT_REFUSED_CODES, RETRY_MS, type CrashFlushResult, type Waiting } from './model.js';
import { Refusals } from '../refusals.js';
import type { CrashQueue } from './queue.js';

export interface SenderDeps {
  api: Api;
  queue: CrashQueue;
  subject: () => string | null;
}

/** Sends the waiting reports, oldest first, one at a time; what the server asks for after a report (picture, frames) follows it. */
export class CrashSender {
  private readonly waitUntil = new Map<string, number>();
  private readonly refusals = new Refusals(1);

  constructor(private readonly d: SenderDeps) {}

  async flush(now = Date.now()): Promise<CrashFlushResult> {
    const result: CrashFlushResult = { sent: 0, dropped: [] };
    const subject = this.d.subject();
    if (!subject) return result;
    const queue = await this.d.queue.list(subject);
    const ids = new Set(queue.map((e) => e.w.reportId));
    for (const id of this.waitUntil.keys()) if (!ids.has(id)) this.waitUntil.delete(id);
    let parked: string | null = null;
    for (const { key, w } of queue) {
      if ((this.waitUntil.get(w.reportId) ?? 0) > now) continue;
      try {
        await this.sendOne(key, w, subject, result);
        await this.d.queue.remove(key);
        this.waitUntil.delete(w.reportId);
        this.refusals.served([w.reportId]);
        result.sent += 1;
      } catch (err) {
        const e = isKrtuworksError(err) ? err : new KrtuworksError('network_error', String(err));
        if (!e.authLayer && !w.crashId && (REPORT_REFUSED.has(e.status) || REPORT_REFUSED_CODES.has(e.code))) {
          await this.d.queue.remove(key);
          result.dropped.push({ reportId: w.reportId, code: e.code, part: 'report' });
          continue;
        }
        if (e.status === 500 && !e.authLayer) {
          // An error of the server's own: this report goes after the others, and is given up only when the server keeps taking others.
          if (this.refusals.refused([w.reportId]) === 'give_up') {
            await this.d.queue.remove(key);
            result.dropped.push({ reportId: w.reportId, code: e.code, part: w.crashId ? (w.screenshot && w.wants?.screenshot ? 'screenshot' : 'replay') : 'report' });
            continue;
          }
          this.waitUntil.set(w.reportId, now + RETRY_MS);
          parked ??= e.code;
          continue;
        }
        if (e.code !== 'context_changed') this.waitUntil.set(w.reportId, now + (e.retryAfter !== null ? e.retryAfter * 1000 : e.waiting ? WAITING_BACKOFF_MS : RETRY_MS));
        return { ...result, stoppedBy: e.code };
      }
    }
    return parked ? { ...result, stoppedBy: parked } : result;
  }

  /** The report, then the picture and frames it asked for; what is done is written back so a cut send goes on from there. */
  private async sendOne(key: string, w: Waiting, subject: string, result: CrashFlushResult): Promise<void> {
    if (!w.crashId) {
      const answer = await this.d.api.player('/v1/me/crashes', { method: 'POST', json: w.body, owner: subject });
      const report = answer.json?.report as { id?: unknown; wants?: { screenshot?: unknown; replay?: unknown } } | undefined;
      if (typeof report?.id !== 'string') throw new KrtuworksError('invalid_answer', 'The server answered without the report.');
      w.crashId = report.id;
      w.wants = { screenshot: report.wants?.screenshot === true, replay: report.wants?.replay === true };
      if ((w.screenshot && w.wants.screenshot) || (w.replay && w.wants.replay)) await this.d.queue.update(key, w);
    }
    if (w.screenshot && w.wants?.screenshot) {
      await this.sendFile(w, 'screenshot', subject, result);
      w.screenshot = null;
      if (w.replay && w.wants.replay) await this.d.queue.update(key, w);
    }
    if (w.replay && w.wants?.replay) await this.sendFile(w, 'replay', subject, result);
  }

  /** A picture the report asked for; one it already has is done, one refused for good is let go. */
  private async sendFile(w: Waiting, part: 'screenshot' | 'replay', owner: string, result: CrashFlushResult): Promise<void> {
    const path = `/v1/me/crashes/${encodeURIComponent(w.crashId!)}/${part}`;
    try {
      if (part === 'screenshot') {
        await this.d.api.player(path, { method: 'PUT', body: w.screenshot!.bytes as BodyInit, headers: { 'content-type': w.screenshot!.type }, owner });
      } else {
        await this.d.api.player(path, { method: 'PUT', json: { frames: w.replay!.map((f) => ({ at: f.at, image: f.image })) }, owner });
      }
    } catch (err) {
      if (!isKrtuworksError(err) || err.authLayer || err.keepsQueued || FILE_TRANSIENT_CODES.has(err.code) || !FILE_REFUSED.has(err.status)) throw err;
      if (err.code !== `${part}_exists`) result.dropped.push({ reportId: w.reportId, code: err.code, part });
    }
  }

  resetBackoff(): void {
    this.waitUntil.clear();
  }
}
