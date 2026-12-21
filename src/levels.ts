import type { EventPosition, TrackOptions } from './events.js';
import type { PositionSampler } from './positions.js';
import type { LevelRef, ProgressionTracker } from './progression.js';

export interface LevelsDeps {
  /** The app is a game: levels, deaths and positions are for games only. */
  game: boolean;
  tracker: ProgressionTracker;
  positions: PositionSampler;
  /** Seconds of active play in this launch. */
  activeSeconds: () => number;
  /** Records an event of the app's (a family or its own type). */
  track: (type: string, data: Record<string, unknown>, options?: TrackOptions) => boolean;
}

/** What a level in play adds to the events a game sends: attempts, deaths and where the player is. */
export class Levels {
  constructor(private readonly d: LevelsDeps) {}

  /** The account is gone: the levels counted for it go. */
  delete(owner: string): Promise<void> {
    return this.d.tracker.delete(owner);
  }

  async start(level: LevelRef): Promise<void> {
    if (this.d.game) await this.d.tracker.start(level);
  }

  complete(score?: number): void {
    if (this.d.game) this.d.tracker.finish('complete', { score });
  }

  fail(score?: number): void {
    if (this.d.game) this.d.tracker.finish('fail', { score });
  }

  quit(): void {
    if (this.d.game) this.d.tracker.finish('quit');
  }

  checkpoint(name: string): void {
    if (this.d.game) this.d.tracker.checkpoint(name);
  }

  async restart(): Promise<void> {
    if (this.d.game) await this.d.tracker.restart();
  }

  /** The level in play, when there is one. */
  get inPlay(): LevelRef | null {
    return this.d.tracker.inPlay;
  }

  /** The level in play as a report names it (`world/level/part`). */
  label(): string | null {
    const place = this.d.tracker.inPlay;
    return place ? [place.world, place.level, place.part].filter(Boolean).join('/') : null;
  }

  /** A level that is left for good is told as a quit (a page that goes, the SDK stopping), whatever the app type. */
  endForGood(): void {
    this.d.tracker.finish('quit');
  }

  /** A death, counted toward the level in play and told with its place. Games only: false in an app. */
  death(cause: string, extra: { enemy?: string; position?: EventPosition } = {}): boolean {
    if (!this.d.game) return false;
    const place = this.d.tracker.noteDeath();
    return this.d.track(
      'death',
      { cause, ...(extra.enemy ? { enemy: extra.enemy } : {}), ...(place?.world ? { world: place.world } : {}), ...(place?.level ? { level: place.level } : {}) },
      { position: extra.position },
    );
  }

  /**
   * Where the player is now: call it as often as the game likes (every frame is fine). At most one
   * `position_sample` goes out per `positionSampleSeconds` of active play, carrying the seconds since the one
   * before, with the level in play. Games only, with the positions module on; returns whether a sample was kept.
   */
  samplePosition(position: EventPosition): boolean {
    if (!this.d.game) return false;
    if (!position || (position.space !== 'world' && position.space !== 'screen') || typeof position.area !== 'string' || !position.area) {
      throw new TypeError('position is {space: world|screen, area, x, y, z?}');
    }
    if (![position.x, position.y, position.z ?? 0].every((n) => typeof n === 'number' && Number.isFinite(n))) throw new TypeError('position x, y and z are finite numbers');
    const seconds = this.d.positions.due(this.d.activeSeconds());
    if (seconds === null) return false;
    const place = this.d.tracker.inPlay;
    return this.d.track(
      'position_sample',
      { seconds, ...(place?.world ? { world: place.world } : {}), ...(place?.level ? { level: place.level } : {}) },
      { position },
    );
  }

  /** The last player's position clock is not the next player's. */
  forgetPlayer(): void {
    this.d.positions.reset();
  }
}
