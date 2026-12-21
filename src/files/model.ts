import { KrtuworksError } from '../errors.js';

export interface FileVersion {
  id: string;
  slot: string;
  device: string | null;
  generation: number;
  sizeBytes: number;
  sha256: string;
  platform: string | null;
  build: string | null;
  savedAt: string;
  fromMerge: boolean;
}

export interface SlotView {
  key: string;
  kind: 'SAVE' | 'PROFILE' | 'SETTINGS' | 'DEVICE_SETTINGS';
  name: string;
  retired: boolean;
  file: FileVersion | null;
  /** After a merge: the other account's version, waiting for the player's choice. */
  conflict: FileVersion | null;
  devices: FileVersion[];
}

export interface FileRead {
  bytes: Uint8Array;
  /** A save of this slot started on this device while the read ran: the read is older than what the player has here. */
  newerLocalSave: boolean;
  /** The version read (null when it is a similar device's file: a starting point, not this device's). */
  version: { id: string; generation: number; sha256: string; savedAt: string } | null;
  similarDevice: boolean;
}

/** An upload written to the store before it is sent, so a relaunch finishes it with the same id. */
export interface PendingUpload {
  uploadId: string;
  owner: string;
  slot: string;
  device: string | null;
  base: string | null;
  /** Whether the save named a base (If-Match / If-None-Match: *); a resend sends exactly the same. */
  conditional: boolean;
  sha256: string;
  bytes: Uint8Array;
  deviceInfo: Record<string, string | number> | null;
  savedAt: number;
  /** The save's place among its lane's saves on this device: a persistent counter, never the clock. None: saved before saves were numbered. */
  order?: number;
  /** Saved before saves were numbered: orders the saves made in the same millisecond. */
  seq?: number;
  /** 2: when it was last sent is in its own key (none = never sent). An older record was sent when it was made. */
  v?: 2;
}

export type ResumeOutcome = 'saved' | 'refused' | 'waiting' | 'replaced';

/**
 * How long after its last send an upload the server does not know can still arrive (an edge holds a
 * whole request before it reaches the server). Past it, a save no one heard of is gone.
 */
export const ARRIVAL_WINDOW_MS = 15 * 60_000;

export interface SaveOptions {
  /** The version this one replaces (its id, the ETag of a read), or null for an empty slot. SETTINGS-like slots need neither. */
  base?: string | null;
  /** DEVICE_SETTINGS: this device's id and description (`os`, `gpu`, `ramMb`, `screenWidth`, `screenHeight`). */
  device?: string;
  deviceInfo?: Record<string, string | number>;
}

export const POLL_LIMIT_MS = 60_000;
/** A settings slot takes one write this often; newer content replaces the one waiting for its turn. */
export const SETTINGS_WRITE_MS = 30_000;
/** The wait before another try when the server answered `too_many_writes` without a Retry-After (its limit is 10 s per slot). */
export const WRITE_RETRY_MS = 10_000;

/** A settings-like save held for its turn: only the newest of a lane waits, the older ones end with `save_replaced`. */
export interface HeldWrite {
  upload: PendingUpload;
  resolve: (version: FileVersion) => void;
  reject: (err: unknown) => void;
}

export interface LaneWrites {
  timer: ReturnType<typeof setTimeout> | null;
  held: HeldWrite | null;
  lastAt: number;
}

export const replaced = (): KrtuworksError => new KrtuworksError('save_replaced', 'A newer save of this slot took the place of this one before it was sent.', 409);
