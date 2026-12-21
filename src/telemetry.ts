import { moduleOfEventType, type Module } from './config.js';
import { clipText } from './text.js';
import type { Consent } from './consent.js';
import type { BugReports } from './bugs.js';
import type { CrashReports } from './crashes.js';
import type { EventQueue, TrackOptions } from './events.js';
import type { Family, FamilyData } from './families.js';
import type { LevelRef } from './progression.js';
import type { RemoteConfig } from './remoteConfig.js';
import type { SessionKeeper } from './sessions.js';

const EVENT_TYPE = /^[a-z][a-z0-9_]{0,63}$/;

export interface TelemetryDeps {
  events: Pick<EventQueue, 'add'>;
  sessions: Pick<SessionKeeper, 'session'>;
  bugs: Pick<BugReports, 'noteEvent' | 'log'>;
  crashes: Pick<CrashReports, 'noteEvent' | 'log'>;
  consent: Pick<Consent, 'isOff'>;
  config: Pick<RemoteConfig, 'switchForBuild' | 'moduleOn'>;
  /** The level in play, when there is one. */
  place: () => LevelRef | null;
}

/** The events the app tells: a family or its own type, kept only while the module, the build and the player's choice allow. */
export class Telemetry {
  constructor(private readonly d: TelemetryDeps) {}

  /**
   * Records an event (a family or the app's own type). Nothing is made when its module is off, the
   * owner switched this build's telemetry off, or the player turned statistics off. Returns whether
   * the event was kept.
   */
  track<F extends Family>(type: F, data: FamilyData[F], options?: TrackOptions): boolean;
  track(type: string, data?: Record<string, unknown>, options?: TrackOptions): boolean;
  track(type: string, data?: Record<string, unknown>, options: TrackOptions = {}): boolean {
    if (!EVENT_TYPE.test(type)) throw new TypeError(`"${type}" is not an event type (a lowercase letter, then lowercase letters, digits and _; at most 64)`);
    if (!this.allowed(moduleOfEventType(type))) return false;
    const sessionId = this.d.sessions.session?.id;
    const made = this.d.events.add({
      type,
      ...(sessionId ? { sessionId } : {}),
      ...(options.schemaVersion !== undefined ? { schemaVersion: options.schemaVersion } : {}),
      ...(options.position ? { position: options.position } : {}),
      ...(data && Object.keys(data).length ? { data } : {}),
    });
    this.d.bugs.noteEvent(made);
    this.d.crashes.noteEvent(made);
    return true;
  }

  private allowed(module: Module): boolean {
    if (this.d.consent.isOff) return false;
    if (this.d.config.switchForBuild()) return false;
    return this.d.config.moduleOn(module);
  }

  /** An error the game caught, as the errors family tells it. */
  error(err: unknown, extra: { kind?: FamilyData['error']['kind']; fingerprint?: string; handled?: boolean } = {}): boolean {
    const message = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    this.d.bugs.log(`error ${message}`);
    this.d.crashes.log(`error ${message}`);
    const place = this.d.place();
    return this.track('error', {
      kind: extra.kind ?? 'exception',
      message: clipText(message, 500),
      ...(extra.fingerprint ? { fingerprint: clipText(extra.fingerprint, 100) } : {}),
      handled: extra.handled ?? true,
      ...(place?.world ? { world: place.world } : {}),
      ...(place?.level ? { level: place.level } : {}),
    });
  }

  /** A line for the log of the next bug or crash report. */
  log(message: string): void {
    this.d.bugs.log(message);
    this.d.crashes.log(message);
  }
}
