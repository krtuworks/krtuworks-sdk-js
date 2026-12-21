import type { Api } from './api.js';
import type { ResolvedOptions } from './config.js';
import { KrtuworksError, isKrtuworksError } from './errors.js';
import { sha256Hex, uuidV4 } from './ids.js';
import { withLock } from './locks.js';
import type { KrtuStore } from './store.js';
import { UPLOAD_ORDER_FAMILY, clientPrefix, ownerOfKey } from './ownerKeys.js';
import { ARRIVAL_WINDOW_MS, POLL_LIMIT_MS, SETTINGS_WRITE_MS, replaced, type FileRead, type FileVersion, type PendingUpload, type ResumeOutcome, type SaveOptions, type SlotView } from './files/model.js';
import { WritePacing } from './files/pacing.js';
import { allOf, eachOf } from './playerData.js';

export type { FileRead, FileVersion, ResumeOutcome, SaveOptions, SlotView } from './files/model.js';

/** One lane per player, slot and device. */
const laneId = (upload: Pick<PendingUpload, 'owner' | 'slot' | 'device'>): string => JSON.stringify([upload.owner, upload.slot, upload.device ?? null]);

/**
 * The player's files in the app's slots: a save is
 * written to the store first, sent with its upload id as the Idempotency-Key and asked about until it
 * is final; a conflict comes back with the slot's current version for the game's choice screen.
 */
export class Files {
  /** Per slot (and device), bumped by every save started here: a read compares it before and after. */
  private readonly revisions = new Map<string, number>();
  /** Per lane: the highest order number this instance gave, so the order holds also while the store cannot be read. */
  private readonly given = new Map<string, number>();
  /** Per lane: the saves still being hashed and stored, so they join the lane in the order they were made. */
  private readonly entering = new Map<string, Promise<void>>();
  private readonly pacing: WritePacing;

  constructor(
    private readonly opts: ResolvedOptions,
    private readonly api: Api,
    private readonly store: KrtuStore,
    private readonly subject: () => string | null,
    private readonly generation: () => number,
    /** Whether the owner's account is erased on this device: a save of such an owner is not kept. */
    private readonly erased: (owner: string) => boolean,
    /** Told after every save the server activated (the client's link reminder counts the first one). */
    private readonly onSaved: () => void = () => undefined,
    /** How often a settings slot takes a write (a test sets it shorter). */
    settingsWriteMs: number = SETTINGS_WRITE_MS,
  ) {
    this.pacing = new WritePacing({
      settingsWriteMs,
      laneLock: (upload) => this.laneLock(upload),
      pump: (upload) => this.pump(upload, () => undefined),
      forget: (uploadId) => this.forget(uploadId),
    });
  }

  private revisionKey(slot: string, device?: string | null): string {
    return `${slot}\u0000${device ?? ''}`;
  }

  private path(slot?: string): string {
    const base = `/v1/apps/${encodeURIComponent(this.opts.slug)}/files`;
    return slot === undefined ? base : `${base}/${encodeURIComponent(slot)}`;
  }

  private uploadKey(uploadId: string): string {
    return `krtu:${this.opts.clientId}:upload:${uploadId}`;
  }

  private sentKey(uploadId: string): string {
    return `krtu:${this.opts.clientId}:uploadSent:${uploadId}`;
  }

  /** One lane per player, slot and device: its saves go one at a time, oldest first. */
  private laneLock(upload: Pick<PendingUpload, 'owner' | 'slot' | 'device'>): string {
    return `krtu:${this.opts.clientId}:uploadLane:${laneId(upload)}`;
  }

  private async forget(uploadId: string): Promise<void> {
    await this.store.delete(this.uploadKey(uploadId));
    await this.store.delete(this.sentKey(uploadId));
  }

  /** When the upload was last sent; null when it never was. */
  private async sentAt(upload: PendingUpload): Promise<number | null> {
    const at = await this.store.get<number>(this.sentKey(upload.uploadId));
    if (typeof at === 'number') return at;
    return upload.v === 2 ? null : upload.savedAt;
  }

  /**
   * Whether `a` was saved before `b` on this device. Saves count in the order of their persistent number, never
   * by the device clock (a clock set wrong, or corrected when the network returns, must not let an older save
   * replace a newer one). A save made before saves were numbered (no number) is older than every numbered one
   * and is ordered among its kind by its clock time.
   */
  private static before(a: PendingUpload, b: PendingUpload): boolean {
    if (a.order !== undefined && b.order !== undefined) return a.order !== b.order ? a.order < b.order : a.uploadId < b.uploadId;
    if (a.order !== undefined || b.order !== undefined) return a.order === undefined;
    if (a.savedAt !== b.savedAt) return a.savedAt < b.savedAt;
    if ((a.seq ?? 0) !== (b.seq ?? 0)) return (a.seq ?? 0) < (b.seq ?? 0);
    return a.uploadId < b.uploadId;
  }

  private get orderPrefix(): string {
    return `${clientPrefix(this.opts.clientId)}${UPLOAD_ORDER_FAMILY}`;
  }

  private orderKey(upload: Pick<PendingUpload, 'owner' | 'slot' | 'device'>): string {
    return `${this.orderPrefix}${laneId(upload)}`;
  }

  /**
   * The next number of a lane's saves: above the last one given on this device, which is kept in the store apart from the
   * saves themselves (they leave it when sent, the number does not), under a lock shared by the origin's tabs.
   */
  private async nextOrder(upload: Pick<PendingUpload, 'owner' | 'slot' | 'device'>): Promise<number> {
    return withLock(`krtu:${this.opts.clientId}:uploadOrdering`, async () => {
      const key = this.orderKey(upload);
      const stored = await this.store.get<number>(key);
      const next = Math.max(typeof stored === 'number' ? stored : 0, this.given.get(key) ?? 0) + 1;
      this.given.set(key, next);
      await this.store.set(key, next);
      return next;
    });
  }

  /** The store's uploads of `upload`'s lane, oldest first. */
  private async lane(upload: PendingUpload): Promise<PendingUpload[]> {
    const out: PendingUpload[] = [];
    for (const key of await this.store.keys(`krtu:${this.opts.clientId}:upload:`)) {
      const u = await this.store.get<PendingUpload>(key);
      if (u && u.owner === upload.owner && u.slot === upload.slot && (u.device ?? null) === (upload.device ?? null)) out.push(u);
    }
    return out.sort((a, b) => (Files.before(a, b) ? -1 : Files.before(b, a) ? 1 : 0));
  }

  async list(): Promise<{ slots: SlotView[]; limits: Record<string, number> }> {
    return this.listFor(undefined);
  }

  private async listFor(owner: string | undefined): Promise<{ slots: SlotView[]; limits: Record<string, number> }> {
    const answer = await this.api.player(this.path(), { owner });
    return answer.json as unknown as { slots: SlotView[]; limits: Record<string, number> };
  }

  /** A slot's current version; null when `ifNoneMatch` (a version id held) is still current. */
  async read(slot: string, options: { device?: string; deviceInfo?: Record<string, string | number>; ifNoneMatch?: string } = {}): Promise<FileRead | null> {
    const revisionKey = this.revisionKey(slot, options.device);
    const revision = this.revisions.get(revisionKey) ?? 0;
    const answer = await this.api.player(this.path(slot), {
      query: { device: options.device, platform: this.opts.platform, ...options.deviceInfo },
      headers: options.ifNoneMatch ? { 'if-none-match': options.ifNoneMatch } : {},
      bytes: true,
      accept: [304],
    });
    if (answer.status === 304) return null;
    const etag = answer.headers.get('etag');
    const similar = answer.headers.get('x-krtu-similar-device') === 'true';
    return {
      bytes: answer.bytes ?? new Uint8Array(),
      newerLocalSave: (this.revisions.get(revisionKey) ?? 0) !== revision,
      similarDevice: similar,
      version: etag
        ? {
            id: etag.replace(/^W\//, '').replace(/"/g, ''),
            generation: Number(answer.headers.get('x-krtu-generation') ?? 0),
            sha256: answer.headers.get('x-krtu-sha256') ?? '',
            savedAt: answer.headers.get('x-krtu-saved-at') ?? '',
          }
        : null,
    };
  }

  /**
   * Saves a new version of `slot`. Resolves with the new version once the server activated it; rejects
   * with `file_conflict` (`details.current`: the version now in the slot) when another one came first,
   * and with `save_replaced` when a newer save of the slot took its place before it was sent.
   */
  async save(slot: string, data: Uint8Array, options: SaveOptions = {}): Promise<FileVersion> {
    const owner = this.subject();
    if (!owner) throw new KrtuworksError('signed_out', 'No player is signed in.');
    if (this.erased(owner)) throw new KrtuworksError('account_deleted', 'The account was deleted; the save was dropped.', 401);
    const revisionKey = this.revisionKey(slot, options.device);
    this.revisions.set(revisionKey, (this.revisions.get(revisionKey) ?? 0) + 1);
    // The order is taken when the game saves, not when hashing ends: a large save hashed after a smaller,
    // newer one must still count as the older (the steps of a lane run in the order they were made).
    const savedAt = Date.now();
    const device = options.device ?? null;
    const lane = this.laneLock({ owner, slot, device });
    const step = (this.entering.get(lane) ?? Promise.resolve()).then(async () => {
      const order = await this.nextOrder({ owner, slot, device });
      const upload: PendingUpload = {
        uploadId: uuidV4(),
        owner,
        slot,
        device,
        base: options.base ?? null,
        conditional: options.base !== undefined,
        sha256: await sha256Hex(data),
        bytes: data,
        deviceInfo: options.deviceInfo ?? null,
        savedAt,
        order,
        v: 2,
      };
      await this.store.set(this.uploadKey(upload.uploadId), upload);
      if (this.erased(owner)) throw new KrtuworksError('account_deleted', 'The account was deleted; the save was dropped.', 401);
      // Joining the lane happens inside the step, so the saves of a lane join it in the order they were made.
      return { sent: upload.conditional ? this.pacing.writeNow(upload) : this.pacing.paced(upload) };
    });
    const tail = step.then(
      () => undefined,
      () => undefined,
    );
    this.entering.set(lane, tail);
    void tail.then(() => {
      if (this.entering.get(lane) === tail) this.entering.delete(lane);
    });
    return (await step).sent;
  }

  /** Sends the settings saves waiting for their turn now (the app pauses or ends). */
  async flushWrites(): Promise<void> {
    await Promise.all([...this.entering.values()]);
    await this.pacing.releaseAll();
  }

  /**
   * Sends `target` in its lane's order. An earlier save of the lane that was never sent is replaced by the
   * newer one; an earlier save that was sent is settled first (asked how it ended, or sent again with its
   * id), so an older copy never lands after a newer one. `target` itself is replaced when a newer save of
   * the lane waits behind it, unsent. `tell` hears what became of the earlier ones.
   */
  private async pump(target: PendingUpload, tell: (upload: PendingUpload, outcome: ResumeOutcome, code?: string) => void): Promise<FileVersion> {
    return withLock(this.laneLock(target), async () => {
      const lane = await this.lane(target);
      const at = lane.findIndex((u) => u.uploadId === target.uploadId);
      if (at < 0) return this.settledElsewhere(target);
      // The earlier ones never sent go first: this save replaces them whatever became of the others.
      const sentEarlier: PendingUpload[] = [];
      for (const earlier of lane.slice(0, at)) {
        if ((await this.sentAt(earlier)) !== null) sentEarlier.push(earlier);
        else {
          await this.forget(earlier.uploadId);
          tell(earlier, 'replaced');
        }
      }
      for (const earlier of sentEarlier) {
        const ended = await this.settleEarlier(earlier);
        tell(earlier, ended.outcome, ended.code);
      }
      if (at < lane.length - 1 && (await this.sentAt(target)) === null) {
        await this.forget(target.uploadId);
        throw replaced();
      }
      return this.send(target);
    });
  }

  /**
   * An earlier save of a lane that was sent and whose outcome is not known here: how it ended, before
   * anything newer goes. Throws when it has not ended yet (or the server cannot be asked): the lane waits.
   */
  private async settleEarlier(upload: PendingUpload): Promise<{ outcome: ResumeOutcome; code?: string }> {
    let state: Record<string, unknown> | null;
    try {
      state = (await this.api.player(`${this.path(upload.slot)}/uploads/${upload.uploadId}`, { owner: upload.owner })).json;
    } catch (err) {
      if (!isKrtuworksError(err, 'upload_not_found')) throw err;
      // The server never had it. A save with a version check is replaced at once: should it still arrive,
      // the newer save holds the slot and the check refuses it. One without a check could land over the
      // newer save, so it is replaced only once it can no longer arrive.
      if (upload.conditional || Date.now() - ((await this.sentAt(upload)) ?? 0) >= ARRIVAL_WINDOW_MS) {
        await this.forget(upload.uploadId);
        return { outcome: 'replaced' };
      }
      // It may still be on its way: sent again with its id, the server takes both as one upload.
      try {
        await this.send(upload);
        return { outcome: 'saved' };
      } catch (sent) {
        if (isKrtuworksError(sent) && !sent.keepsQueued && sent.code !== 'upload_pending') return { outcome: 'refused', code: sent.code };
        throw sent;
      }
    }
    if (state?.status === 'ACTIVATED') {
      await this.forget(upload.uploadId);
      this.onSaved();
      return { outcome: 'saved' };
    }
    if (state?.status === 'REJECTED') {
      await this.forget(upload.uploadId);
      return { outcome: 'refused', code: String(state.code ?? 'write_failed') };
    }
    throw new KrtuworksError('upload_pending', 'An earlier save of this slot is still being written; this one goes after it.', 202, null, { uploadId: upload.uploadId });
  }

  /** The save's record is gone: another tab or a resume finished or replaced it; the server says how it ended. */
  private async settledElsewhere(upload: PendingUpload): Promise<FileVersion> {
    let state: Record<string, unknown> | null;
    try {
      state = (await this.api.player(`${this.path(upload.slot)}/uploads/${upload.uploadId}`, { owner: upload.owner })).json;
    } catch (err) {
      if (isKrtuworksError(err, 'upload_not_found')) throw replaced();
      throw err;
    }
    return this.settle(upload, state);
  }

  private async send(upload: PendingUpload): Promise<FileVersion> {
    const headers: Record<string, string> = { 'idempotency-key': upload.uploadId, 'content-type': 'application/octet-stream' };
    if (upload.conditional) {
      if (upload.base) headers['if-match'] = upload.base;
      else headers['if-none-match'] = '*';
    }
    await this.store.set(this.sentKey(upload.uploadId), Date.now());
    // The mark carries no owner, so the fence of an erasure does not hold it back: an erased owner's mark is taken away again here.
    if (this.erased(upload.owner)) {
      await this.forget(upload.uploadId);
      throw new KrtuworksError('account_deleted', 'The account was deleted; the save was dropped.', 401);
    }
    let answer;
    try {
      answer = await this.api.player(this.path(upload.slot), {
        method: 'PUT',
        query: { platform: this.opts.platform, build: this.opts.build, device: upload.device ?? undefined, ...(upload.deviceInfo ?? {}) },
        headers,
        body: upload.bytes as BodyInit,
        accept: [202],
        owner: upload.owner,
      });
    } catch (err) {
      // Only a refusal of the save itself (or a gone account) lets it go; a retry, a waiting refusal
      // (a merge, a ban, a switch) or a credentials failure keeps it on the device.
      if (isKrtuworksError(err) && !err.keepsQueued) await this.forget(upload.uploadId);
      throw err;
    }
    if (answer.status === 201) return this.done(upload, (answer.json?.file as FileVersion) ?? null);
    return this.settle(upload, answer.json);
  }

  /** Reads an upload's state (200 again or 202) until it is final. */
  private async settle(upload: PendingUpload, state: Record<string, unknown> | null): Promise<FileVersion> {
    const started = Date.now();
    const generation = this.generation();
    let wait = 1000;
    let current = state;
    for (;;) {
      const status = current?.status;
      if (status === 'ACTIVATED') return this.done(upload, null, current?.file as { id: string } | null);
      if (status === 'REJECTED') {
        await this.forget(upload.uploadId);
        const code = String(current?.code ?? 'write_failed');
        const details: Record<string, unknown> = { upload: current };
        // The chooser needs the version now in the slot, which the upload's record does not carry.
        if (code === 'file_conflict') details.current = await this.currentOf(upload).catch(() => undefined);
        throw new KrtuworksError(code, 'The save was refused.', 409, null, details);
      }
      if (Date.now() - started > POLL_LIMIT_MS) {
        throw new KrtuworksError('upload_pending', 'The save is still being written; it is finished on a later launch.', 202, null, { uploadId: upload.uploadId });
      }
      await new Promise((r) => setTimeout(r, wait));
      wait = Math.min(8000, wait * 2);
      // Another player now: this upload is asked about with its own player's token on a later sign-in.
      if (this.generation() !== generation) throw new KrtuworksError('context_changed', 'The player changed while the save was being written; it is finished when that player signs in again.');
      const answer = await this.api.player(`${this.path(upload.slot)}/uploads/${upload.uploadId}`, { owner: upload.owner });
      current = answer.json;
    }
  }

  /** The version now in `upload`'s slot (for its device in a DEVICE_SETTINGS slot), or undefined. */
  private async currentOf(upload: PendingUpload): Promise<FileVersion | undefined> {
    const slot = (await this.listFor(upload.owner)).slots.find((s) => s.key === upload.slot);
    if (upload.device) return slot?.devices.find((v) => v.device === upload.device) ?? undefined;
    return slot?.file ?? undefined;
  }

  private async done(upload: PendingUpload, file: FileVersion | null, ref?: { id: string } | null): Promise<FileVersion> {
    await this.forget(upload.uploadId);
    this.onSaved();
    if (file) return file;
    // An answer replayed from the upload's record names the version; read the slot for the whole of it.
    const list = await this.listFor(upload.owner);
    const slot = list.slots.find((s) => s.key === upload.slot);
    const versions = [slot?.file, ...(slot?.devices ?? [])].filter((v): v is FileVersion => !!v);
    const found = versions.find((v) => v.id === ref?.id) ?? versions[0];
    if (!found) throw new KrtuworksError('file_not_found', 'The saved version is no longer the slot\'s.', 404);
    return found;
  }

  /**
   * Saves left unfinished by an earlier launch (an answer lost, a 202, made offline): finishes the
   * signed-in player's, the newest of each slot (and device) last; an older one never sent is replaced.
   */
  async resume(): Promise<Array<{ uploadId: string; slot: string; outcome: ResumeOutcome; code?: string }>> {
    const owner = this.subject();
    const out: Array<{ uploadId: string; slot: string; outcome: ResumeOutcome; code?: string }> = [];
    if (!owner) return out;
    const uploads = `krtu:${this.opts.clientId}:upload:`;
    const sent = `krtu:${this.opts.clientId}:uploadSent:`;
    const ids = new Set((await this.store.keys(uploads)).map((k) => k.slice(uploads.length)));
    for (const key of await this.store.keys(sent)) if (!ids.has(key.slice(sent.length))) await this.store.delete(key);
    const newest = new Map<string, PendingUpload>();
    for (const id of ids) {
      const upload = await this.store.get<PendingUpload>(this.uploadKey(id));
      if (!upload || upload.owner !== owner) continue;
      const lane = this.laneLock(upload);
      const held = newest.get(lane);
      if (!held || Files.before(held, upload)) newest.set(lane, upload);
    }
    const tell = (u: PendingUpload, outcome: ResumeOutcome, code?: string): void => {
      out.push({ uploadId: u.uploadId, slot: u.slot, outcome, ...(code ? { code } : {}) });
    };
    for (const upload of newest.values()) {
      try {
        // Sent again with the same id and bytes: the server answers what the first one did.
        await this.pump(upload, tell);
        tell(upload, 'saved');
      } catch (err) {
        const code = isKrtuworksError(err) ? err.code : 'error';
        tell(upload, code === 'save_replaced' ? 'replaced' : code === 'upload_pending' || (isKrtuworksError(err) && err.keepsQueued) ? 'waiting' : 'refused', code);
      }
    }
    return out;
  }

  /** Saves of another player waiting on this device (a merged account's): the game asks the player what to keep. */
  async waitingFor(owner: string): Promise<Array<{ uploadId: string; slot: string; savedAt: number }>> {
    const out: Array<{ uploadId: string; slot: string; savedAt: number }> = [];
    for (const key of await this.store.keys(`krtu:${this.opts.clientId}:upload:`)) {
      const upload = await this.store.get<PendingUpload>(key);
      if (upload?.owner === owner) out.push({ uploadId: upload.uploadId, slot: upload.slot, savedAt: upload.savedAt });
    }
    return out;
  }

  /**
   * A save another player left waiting (a merged account's) that the player chose to keep:
   * saved now as this player's, over `base` (the slot's version the player saw), with a new upload id.
   */
  async adoptWaiting(uploadId: string, base: string | null): Promise<FileVersion> {
    const waiting = await this.store.get<PendingUpload>(this.uploadKey(uploadId));
    if (!waiting) throw new KrtuworksError('upload_not_found', 'No such waiting save on this device.', 404);
    const saved = await this.save(waiting.slot, waiting.bytes, { base, device: waiting.device ?? undefined, deviceInfo: waiting.deviceInfo ?? undefined });
    await this.forget(uploadId);
    return saved;
  }

  /** The account of `owner` is gone: the saves waiting for it are dropped. */
  async drop(owner: string): Promise<void> {
    await allOf([
      () =>
        eachOf(this.store.keys(`krtu:${this.opts.clientId}:upload:`), async (key) => {
          const upload = await this.store.get<PendingUpload>(key);
          if (upload?.owner !== owner) return;
          await this.forget(upload.uploadId);
          this.pacing.rejectHeld(upload, new KrtuworksError('account_deleted', 'The account was deleted; the save was dropped.', 401));
        }),
      () =>
        eachOf(this.store.keys(this.orderPrefix), async (key) => {
          if (ownerOfKey(this.opts.clientId, key) === owner) await this.store.delete(key);
        }),
    ]);
  }

  /** A waiting save the player chose not to keep. */
  async discardWaiting(uploadId: string): Promise<void> {
    await this.forget(uploadId);
  }

  /** After a merge: keep `keep` (the slot's version or the merged one) over `current` (the one the player saw). */
  async resolve(slot: string, keep: string, current: string): Promise<FileVersion> {
    const answer = await this.api.player(`${this.path(slot)}/resolve`, { method: 'POST', json: { keep, current } });
    return answer.json?.file as FileVersion;
  }
}
