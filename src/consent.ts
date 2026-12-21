import type { Api } from './api.js';
import { ANONYMOUS, eachOf } from './playerData.js';
import { uuidV4 } from './ids.js';
import { withLock } from './locks.js';
import type { KrtuStore } from './store.js';

export interface ConsentDeps {
  clientId: string;
  store: KrtuStore;
  api: Api;
  subject: () => string | null;
  /** The choice changed or was read: what follows it (the crash frame sequence) is applied again. */
  changed: () => void;
}

/** The player's statistics choice in this app: kept on the device per player, read from the server, set by the player. */
export class Consent {
  private optedOut = false;
  /** Bumped by each read, set and player change: a read that is overtaken leaves the choice alone. */
  private turn = 0;
  /** The choice's version as last read from the server (announcement events carry it); null: not known on this device. */
  private version: number | null = null;
  /** Whether this device knows the player's statistics choice (kept or read); unknown counts nothing. */
  private known = false;

  constructor(private readonly d: ConsentDeps) {}

  /** The player turned statistics off (nothing is made or kept). */
  get isOff(): boolean {
    return this.optedOut;
  }

  /** What an announcement event says of the choice: unknown counts nothing. */
  get stats(): { statsAllowed: boolean; consentVersion: number | null } {
    return { statsAllowed: this.known && !this.optedOut, consentVersion: this.known ? this.version : null };
  }

  /** What the last player's answers left in memory: the next player starts from the app's own values. */
  forget(): void {
    this.turn += 1;
    this.optedOut = false;
    this.known = false;
    this.version = null;
  }

  private key(): string {
    return this.keyOf(this.d.subject() ?? ANONYMOUS);
  }

  private keyOf(owner: string): string {
    return `krtu:${this.d.clientId}:optout:${owner}`;
  }

  /** The account is gone: its statistics choice goes. */
  async delete(owner: string): Promise<void> {
    const key = this.keyOf(owner);
    await withLock(`${key}:lock`, async () => {
      await eachOf([key, `${key}:version`, `${key}:stamp`], (name) => this.d.store.delete(name));
    });
  }

  async get(): Promise<boolean> {
    await this.read();
    return this.optedOut;
  }

  async set(optedOut: boolean): Promise<void> {
    const key = this.key();
    const answer = await this.d.api.player('/v1/me/telemetry-opt-out', { method: 'PUT', json: { optedOut } });
    const version = typeof answer.json?.consentVersion === 'number' ? answer.json.consentVersion : null;
    this.turn += 1;
    // The choice is the player's who made it: one who signed in meanwhile keeps their own.
    if (this.key() === key) {
      this.optedOut = optedOut;
      this.known = true;
      this.version = version;
    }
    // A new stamp beside the choice tells every read begun before it (in any tab) that it is stale.
    await withLock(`${key}:lock`, async () => {
      await this.d.store.set(key, optedOut);
      await this.d.store.set(`${key}:version`, version);
      await this.d.store.set(`${key}:stamp`, uuidV4());
    });
    this.d.changed();
  }

  /** The frame sequence follows the player's choice: it runs only while their statistics are on. */
  async read(): Promise<void> {
    try {
      await this.readOnce();
    } finally {
      this.d.changed();
    }
  }

  private async readOnce(): Promise<void> {
    const key = this.key();
    const turn = (this.turn += 1);
    // Another player came in, the choice was set, or a newer read started while this one waited: it is not theirs.
    const current = () => this.key() === key && this.turn === turn;
    const stamp = await this.d.store.get<string>(`${key}:stamp`);
    const kept = await this.d.store.get<boolean>(key);
    const keptVersion = await this.d.store.get<number | null>(`${key}:version`);
    if (!current()) return;
    // A player with nothing kept on this device is on until the server says otherwise (and counts in no announcement statistics).
    this.optedOut = kept ?? false;
    this.known = kept !== undefined;
    this.version = typeof keptVersion === 'number' ? keptVersion : null;
    if (!this.d.subject()) return;
    const answer = await this.d.api.player('/v1/me/telemetry-opt-out');
    if (!current()) return;
    const optedOut = answer.json?.optedOut === true;
    const version = typeof answer.json?.consentVersion === 'number' ? answer.json.consentVersion : null;
    // Saves of the choice take turns in one lock across this device's tabs; each comes back to its stamp first.
    await withLock(`${key}:lock`, async () => {
      if (!current()) return;
      if ((await this.d.store.get<string>(`${key}:stamp`)) !== stamp) {
        // A choice was set (here or in another tab) after this read began: that choice stands.
        const newer = await this.d.store.get<boolean>(key);
        const newerVersion = await this.d.store.get<number | null>(`${key}:version`);
        if (current()) {
          this.optedOut = newer ?? optedOut;
          this.known = true;
          this.version = typeof newerVersion === 'number' ? newerVersion : version;
        }
        return;
      }
      this.optedOut = optedOut;
      this.known = true;
      this.version = version;
      await this.d.store.set(key, optedOut);
      await this.d.store.set(`${key}:version`, version);
    });
  }
}
