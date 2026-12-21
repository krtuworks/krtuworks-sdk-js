import { isKrtuworksError, type KrtuworksError } from '../errors.js';
import { WRITE_RETRY_MS, replaced, type FileVersion, type HeldWrite, type LaneWrites, type PendingUpload } from './model.js';

export interface PacingDeps {
  /** How often a settings slot takes a write. */
  settingsWriteMs: number;
  /** The lane of an upload: one per player, slot and device. */
  laneLock: (upload: Pick<PendingUpload, 'owner' | 'slot' | 'device'>) => string;
  /** Sends the upload in its lane's order. */
  pump: (upload: PendingUpload) => Promise<FileVersion>;
  /** Takes a save off the device. */
  forget: (uploadId: string) => Promise<void>;
}

/** When a save goes out: at once, after a `too_many_writes` wait, or (a settings slot) at its turn with the newest content. */
export class WritePacing {
  /** Per lane: when a settings write last went out and the one waiting for its turn. */
  private readonly writes = new Map<string, LaneWrites>();

  constructor(private readonly d: PacingDeps) {}

  /** Sends a save at once; a `too_many_writes` answer is tried again after its Retry-After. */
  async writeNow(upload: PendingUpload): Promise<FileVersion> {
    try {
      return await this.d.pump(upload);
    } catch (err) {
      if (isKrtuworksError(err, 'too_many_writes')) this.retryLater(upload, err.retryAfter, null);
      throw err;
    }
  }

  /**
   * Tries `upload` again after a `too_many_writes` answer (the save stays on the device meanwhile). `held`
   * is the caller still waiting for it, who hears how it ended.
   */
  private retryLater(upload: PendingUpload, retryAfter: number | null, held: HeldWrite | null): void {
    const timer = setTimeout(
      () => {
        this.d.pump(upload).then(
          (version) => held?.resolve(version),
          (err: unknown) => {
            if (isKrtuworksError(err, 'too_many_writes')) this.retryLater(upload, err.retryAfter, held);
            else held?.reject(err);
          },
        );
      },
      Math.max(1000, (retryAfter ?? WRITE_RETRY_MS / 1000) * 1000),
    );
    // A caller awaiting the save keeps the process up until it lands; a background retry does not.
    if (!held) (timer as { unref?: () => void }).unref?.();
  }

  /**
   * A settings-like save (no base: SETTINGS, DEVICE_SETTINGS) goes out at most once every
   * `SETTINGS_WRITE_MS` per lane, the newest content winning; it is on the device from the moment it is made.
   * `flushWrites` sends what waits at once.
   */
  paced(upload: PendingUpload): Promise<FileVersion> {
    const lane = this.d.laneLock(upload);
    const writes = this.writes.get(lane) ?? { timer: null, held: null, lastAt: 0 };
    this.writes.set(lane, writes);
    return new Promise<FileVersion>((resolve, reject) => {
      const older = writes.held;
      writes.held = { upload, resolve, reject };
      if (older) void this.d.forget(older.upload.uploadId).then(() => older.reject(replaced()));
      const wait = writes.lastAt + this.d.settingsWriteMs - Date.now();
      if (wait <= 0) void this.release(lane);
      // Not unref'd: the caller awaits this save, so the process stays up until it goes (at most settingsWriteMs).
      else if (!writes.timer) writes.timer = setTimeout(() => void this.release(lane), wait);
    });
  }

  private async release(lane: string): Promise<void> {
    const writes = this.writes.get(lane);
    const held = writes?.held;
    if (!writes || !held) return;
    if (writes.timer) clearTimeout(writes.timer);
    writes.timer = null;
    writes.held = null;
    writes.lastAt = Date.now();
    try {
      held.resolve(await this.d.pump(held.upload));
    } catch (err) {
      if (isKrtuworksError(err, 'too_many_writes')) this.retryLater(held.upload, err.retryAfter, held);
      else held.reject(err);
    }
  }

  /** `upload` is the save held for its turn: it ends with `err` and does not go out. */
  rejectHeld(upload: PendingUpload, err: KrtuworksError): void {
    const writes = this.writes.get(this.d.laneLock(upload));
    if (writes?.held?.upload.uploadId !== upload.uploadId) return;
    writes.held.reject(err);
    writes.held = null;
  }

  /** Sends the settings saves waiting for their turn now (the app pauses or ends). */
  async releaseAll(): Promise<void> {
    await Promise.all([...this.writes.keys()].map((lane) => this.release(lane)));
  }
}
