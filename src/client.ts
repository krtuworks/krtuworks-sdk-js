import { Announcements, type AnnouncementsFlushResult } from './announcements.js';
import { Api } from './api.js';
import { avatarReportBody, type AvatarReportReason } from './avatarReports.js';
import { BugReports, type BugFlushResult, type BugReportInput, type BugReportView } from './bugs.js';
import { CrashReports, type CrashedLastTime, type CrashFlushResult, type CrashIssueView, type CrashReportInput } from './crashes.js';
import { Clock } from './clock.js';
import { moduleOfEventType, resolveOptions, type AppType, type KrtuworksOptions, type Module, type ResolvedOptions } from './config.js';
import { KrtuworksError } from './errors.js';
import { ANON, EventQueue, type EventPosition, type FlushResult } from './events.js';
import type { Family, FamilyData } from './families.js';
import { Files } from './files.js';
import { Identity, type IdentityChange, type Player } from './identity.js';
import { Economy } from './economy.js';
import { Entitlements, type Entitlement } from './entitlements.js';
import { PositionSampler } from './positions.js';
import { Presence, type PresenceResult } from './presence.js';
import { ProgressionTracker, type LevelRef } from './progression.js';
import { ProgressQueue, type SortOrder, type StatKind, type UploadMethod } from './progress.js';
import { RemoteConfig, olderThan, type Switch } from './remoteConfig.js';
import { SessionKeeper } from './sessions.js';
import { defaultStore, type KrtuStore } from './store.js';
import { uuidV4 } from './ids.js';
import { withLock } from './locks.js';
import { errorOf, form, send } from './transport.js';

export interface TrackOptions {
  position?: EventPosition;
  /** The version of the app's own schema (or of its extension of a family). */
  schemaVersion?: number;
}

export interface Gate {
  maintenance: { enabled: boolean; message: string | null } | null;
  /** The owner's minimum version is newer than this build: the player must update from the store. */
  updateRequired: boolean;
  switchedOff: Switch | null;
}

export interface ProgressView {
  locale: string | null;
  stats: Array<{
    key: string; name: string; description: string | null; kind: StatKind; valueType: string; value: number | null; updatedAt: string | null;
    /** The stat on each platform (a Steam stat's API name); the native SDKs mirror it there. */
    platformIds: Record<string, string>;
  }>;
  achievements: Array<{
    key: string;
    id: string;
    name: string | null;
    description: string | null;
    hidden: boolean;
    retired: boolean;
    unlocked: boolean;
    unlockedAt: string | null;
    platformIds: Record<string, string>;
    iconUrl: string | null;
    lockedIconUrl: string | null;
  }>;
}

export type LeaderboardDisplay = 'NUMERIC' | 'TIME_SECONDS' | 'TIME_MILLISECONDS';

/** One of the app's leaderboards with the player's own score and rank (`rank`, `score`, `details` are null while the player is not on it). */
export interface LeaderboardView {
  key: string;
  name: string;
  description: string | null;
  sortOrder: SortOrder;
  display: LeaderboardDisplay;
  /** Present when the server tells it: the SDK folds waiting scores only for a board whose method it knows. */
  uploadMethod?: UploadMethod;
  importFromPlatform: boolean;
  /** The board on each platform (Steam's leaderboard name). */
  platformIds: Record<string, string>;
  score: number | null;
  /** Base64 of the bytes submitted with the score. */
  details: string | null;
  /** Competition rank: equal scores share one. */
  rank: number | null;
  /** Rows on the board. */
  entries: number;
}

export interface LeaderboardsView {
  locale: string | null;
  leaderboards: LeaderboardView[];
}

export interface LeaderboardEntry {
  rank: number;
  /** The id the app knows the player by (pairwise). */
  subject: string | null;
  /** The player's Krtuworks username; null when there is none or it could not be read (show "Player"). */
  name: string | null;
  score: number;
  /** Base64 of the bytes submitted with the score. */
  details: string | null;
  updatedAt: string;
  /** The row is the signed-in player's. */
  you: boolean;
}

export interface LeaderboardEntriesView {
  key: string;
  scope: 'global' | 'around';
  sortOrder: SortOrder;
  display: LeaderboardDisplay;
  total: number;
  entries: LeaderboardEntry[];
}

export interface LeaderboardEntriesOptions {
  /** `global` reads from `offset`; `around` centres the window on the player (default `global`). */
  scope?: 'global' | 'around';
  /** 1-100 (server default 25). */
  limit?: number;
  /** Global scope only. */
  offset?: number;
}

/** Why the SDK suggests a guest links a Krtuworks ID now. */
export type LinkReminderReason = 'first_achievement' | 'first_save' | 'play_time';

interface LinkReminderState {
  shownAt: number | null;
  achievement: boolean;
  save: boolean;
  playSeconds: number;
}

export interface MergeSettled {
  previousSubject: string;
  /** Saves the merged account left waiting on this device: the player chooses (files.adoptWaiting / discardWaiting). */
  waitingSaves: Array<{ uploadId: string; slot: string; savedAt: number }>;
}

export interface SendResult {
  progress: Awaited<ReturnType<ProgressQueue['flush']>>;
  crashes: CrashFlushResult;
  bugs: BugFlushResult;
  events: FlushResult;
  announcements: AnnouncementsFlushResult;
}

const FLUSH_MS = 30_000;
const CONFIG_MS = 5 * 60_000;
const PW = /^pw_[A-Za-z0-9_-]{8,120}$/;
const EVENT_TYPE = /^[a-z][a-z0-9_]{0,63}$/;

/**
 * The Krtuworks SDK for web games and apps. One instance per app and environment:
 *
 *   const krtu = await Krtuworks.initialize({ config, environment: 'LIVE', platform: 'WEB', build: '1.0.0' });
 *   await krtu.signInAsGuest({ birthDate: '2001-04-02', acceptedTerms: CURRENT_TERMS });
 *   krtu.track('screen_view', { screen: 'menu' });
 *   await krtu.incrementStat('coins', 5);
 */
export class Krtuworks {
  readonly options: ResolvedOptions;
  readonly config: RemoteConfig;
  readonly files: Files;
  private readonly store: KrtuStore;
  private readonly clock = new Clock();
  private readonly identity: Identity;
  private readonly api: Api;
  private readonly events: EventQueue;
  private readonly progress: ProgressQueue;
  private readonly sessions: SessionKeeper;
  private readonly levels: ProgressionTracker;
  private readonly bugs: BugReports;
  private readonly crashes: CrashReports;
  private readonly presence: Presence;
  private readonly licences: Entitlements;
  /**
   * The player's economy in this app: inventory, catalog, purchases and token fills. A web game reads and
   * fills; it cannot start a real-money purchase (that needs a platform session, Steam, a browser cannot prove).
   */
  readonly economy: Economy;
  /**
   * The app's announcements: the window's pages at a cold launch, the "Announcements" section, the unread badge
   * and what the player did with them (queued on the device, sent with the rest).
   */
  readonly announcements: Announcements;
  private readonly positions: PositionSampler;
  private readonly fetchFn: typeof fetch;
  private optedOut = false;
  /** Bumped by each read, set and player change: a read that is overtaken leaves the choice alone. */
  private optOutTurn = 0;
  /** The statistics choice's version as last read from the server (announcement events carry it); null: not known on this device. */
  private consentVersion: number | null = null;
  /** Whether this device knows the player's statistics choice (kept or read); unknown counts nothing. */
  private consentKnown = false;
  private experiments = new Map<string, unknown>();
  /** Set by `shutdown`: nothing opens again afterwards (a late sign-in answer included). */
  private stopped = false;
  private flushTimer: ReturnType<typeof setInterval> | null = null;
  private configTimer: ReturnType<typeof setInterval> | null = null;
  private readonly mergeListeners = new Set<(merge: MergeSettled) => void>();
  private readonly reminderListeners = new Set<(reason: LinkReminderReason) => void>();
  private countedActive = 0;
  private sessionOwner: string | null = null;
  private readonly detach: Array<() => void> = [];
  private settling: Promise<void> = Promise.resolve();
  private firstLaunchOffline = false;
  private readonly startupListeners = new Set<(startup: 'ready' | 'first_launch_offline') => void>();

  private constructor(options: KrtuworksOptions) {
    this.options = resolveOptions(options);
    this.store = options.store ?? defaultStore();
    this.fetchFn = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.identity = new Identity({ opts: this.options, store: this.store, fetch: this.fetchFn, clock: this.clock });
    this.api = new Api(this.options, this.identity, this.fetchFn, this.clock);
    const subject = () => this.identity.player?.subject ?? null;
    this.events = new EventQueue({ opts: this.options, store: this.store, clock: this.clock, api: this.api, subject });
    this.progress = new ProgressQueue({ opts: this.options, store: this.store, api: this.api, subject });
    this.licences = new Entitlements(this.options.clientId, this.store, this.api, subject);
    this.economy = new Economy(this.options.clientId, this.store, this.api, subject, options.pendingFillMaxAgeMs);
    this.announcements = new Announcements({
      opts: this.options,
      store: this.store,
      api: this.api,
      clock: this.clock,
      subject,
      session: () => this.sessions.reference(),
      gateClosed: () => this.gateClosed(),
      moduleInConfig: () => this.config.moduleOn('announcements'),
      consent: () => ({ statsAllowed: this.consentKnown && !this.optedOut, consentVersion: this.consentKnown ? this.consentVersion : null }),
      sendSoon: () => this.scheduleFlush(),
      sendNow: () => void this.flush().catch(() => undefined),
      log: (message) => this.log(message),
    });
    this.sessions = new SessionKeeper(
      this.options,
      this.api,
      subject,
      (items) => this.licences.fromSession(items),
      () => this.sessionsAllowed(),
    );
    this.config = new RemoteConfig(this.options, this.api, this.store);
    this.bugs = new BugReports(this.options, this.store, this.api, () => subject() ?? ANON, subject);
    this.crashes = new CrashReports(
      this.options,
      this.store,
      this.api,
      () => subject() ?? ANON,
      () => this.identity.generation,
      subject,
      () => this.sessions.session?.id ?? null,
      () => this.config.moduleOn('crashReports') && this.config.switchForBuild()?.mode !== 'ALL',
      () => !this.optedOut && this.config.switchForBuild()?.mode !== 'TELEMETRY',
      () => this.config.crashSettings(),
      () => this.levelLabel(),
    );
    this.presence = new Presence(this.options.clientId, this.store, this.api, subject);
    this.positions = new PositionSampler(this.options.positionSampleSeconds);
    this.files = new Files(this.options, this.api, this.store, subject, () => this.identity.generation, () => void this.remindLinking('first_save').catch(() => undefined));
    this.levels = new ProgressionTracker(
      this.store,
      this.options.clientId,
      () => subject() ?? ANON,
      () => this.sessions.activeSeconds(),
      (data) => void this.track('progression', data),
    );
  }

  /** Makes the SDK ready: the player and the remote config this device kept, then the server in the background. */
  static async initialize(options: KrtuworksOptions): Promise<Krtuworks> {
    const krtu = new Krtuworks(options);
    krtu.sessionOwner = (await krtu.identity.load())?.subject ?? null;
    await krtu.config.load();
    await krtu.presence.load();
    await krtu.licences.load();
    krtu.detach.push(krtu.identity.onChange((change) => krtu.identityChanged(change)));
    await krtu.crashes.start();
    krtu.watchPage();
    krtu.flushTimer = setInterval(() => void krtu.flush().catch(() => undefined), FLUSH_MS);
    krtu.configTimer = setInterval(() => void krtu.refreshConfig().catch(() => undefined), CONFIG_MS);
    for (const t of [krtu.flushTimer, krtu.configTimer]) (t as { unref?: () => void }).unref?.();
    if (krtu.options.firstLaunch === 'online' && !krtu.identity.player && !krtu.config.value) {
      // The very first launch: no player and no config ever kept. Whether the server can be reached is told before the game goes on.
      await krtu.refreshConfig().catch((err: unknown) => {
        if (err instanceof KrtuworksError && err.status === 0) krtu.setFirstLaunchOffline(true);
      });
    } else {
      void krtu.refreshConfig().catch(() => undefined);
    }
    krtu.settling = krtu.settle();
    return krtu;
  }

  // ── Who plays ─────────────────────────────────────────────────────────────

  get player(): Player | null {
    return this.identity.player;
  }

  /** GAME, MOBILE_APP, WEB_APP or DESKTOP_APP, from krtuworks-config.json. */
  get appType(): AppType {
    return this.options.type;
  }

  onIdentityChange(listener: (change: IdentityChange) => void): () => void {
    return this.identity.onChange(listener);
  }

  /** Called when a merged account's waiting queues moved to the signed-in player (after the server confirmed). */
  onMergeSettled(listener: (merge: MergeSettled) => void): () => void {
    this.mergeListeners.add(listener);
    return () => this.mergeListeners.delete(listener);
  }

  /** Plays as a guest on this device; a new guest needs the age screen's answers. */
  async signInAsGuest(input: { birthDate?: string; acceptedTerms?: string } = {}): Promise<Player> {
    return this.identity.signInAsGuest(input);
  }

  /** The Krtuworks ID sign-in address (a guest playing here is carried along unless `carryGuest: false`; if the guest cannot be carried, it throws `guest_carry_failed` and nothing starts). */
  async signInUrl(options: { redirectUri?: string; carryGuest?: boolean } = {}): Promise<string> {
    return this.identity.beginSignIn(options);
  }

  /** In a browser: goes to the sign-in page. */
  async signIn(options: { redirectUri?: string; carryGuest?: boolean } = {}): Promise<void> {
    const url = await this.signInUrl(options);
    await this.events.persist();
    window.location.assign(url);
  }

  /** Finishes the sign-in on the page the player came back to (`location.href` by default). */
  async completeSignIn(callbackUrl?: string | URL): Promise<Player> {
    const url = callbackUrl ?? (typeof window === 'undefined' ? undefined : window.location.href);
    if (!url) throw new TypeError('completeSignIn needs the address the player came back to');
    return this.identity.completeSignIn(url);
  }

  /**
   * Sends what is queued, ends the session and forgets the player. Whom it signs out is fixed when it
   * starts: a player who signs in while the queue is being sent stays signed in, with their session.
   */
  async signOut(): Promise<void> {
    const ticket = await this.identity.beginSignOut();
    await this.flush().catch(() => undefined);
    // A new sign-in of the same player keeps the session going: only the sign-in the sign-out is for ends it.
    const ended = this.sessionOwner === ticket.subject && this.identity.holds(ticket);
    if (ended) await this.sessions.end();
    const signedOut = await this.identity.finishSignOut(ticket);
    // The player signed in again in another tab while this one ended the session: it plays on, with a session.
    if (ended && !signedOut && !this.stopped && this.identity.player?.subject === ticket.subject && !this.sessions.session && this.options.sessions && this.config.moduleOn('sessions')) {
      void this.sessions.start();
    }
  }

  private identityChanged(change: IdentityChange): void {
    if (change.type === 'merging' || this.stopped) return;
    if (change.type === 'signed_out' && change.reason === 'account_deleted' && change.subject) void this.dropOwner(change.subject).catch(() => undefined);
    if (change.type === 'merged' || change.type === 'signed_out' || change.type === 'deletion_pending' || change.type === 'sanctioned') {
      this.sessions.close();
      this.forgetPlayer();
      this.announcements.playerChanged();
      this.sessionOwner = null;
      return;
    }
    // A guest that became a Krtuworks ID is the same player: its session goes on.
    if (this.sessionOwner !== change.player.subject) {
      this.sessions.close();
      this.forgetPlayer();
      this.announcements.playerChanged();
    }
    this.sessionOwner = change.player.subject;
    this.events.resetBackoff();
    this.progress.resetBackoff();
    this.bugs.resetBackoff();
    this.crashes.resetBackoff();
    this.settling = this.settling.then(() => this.settle()).catch(() => undefined);
  }

  /** What the last player's answers left in memory: the next player starts from the app's own values. */
  private forgetPlayer(): void {
    this.positions.reset();
    this.presence.forget();
    this.licences.forget();
    this.experiments = new Map();
    this.optOutTurn += 1;
    this.optedOut = false;
    this.consentKnown = false;
    this.consentVersion = null;
    this.crashes.applySettings();
  }

  /** The account of `subject` is gone: everything waiting for it on this device is dropped. */
  private async dropOwner(subject: string): Promise<void> {
    await Promise.all([
      this.events.drop(subject),
      this.progress.drop(subject),
      this.bugs.drop(subject),
      this.crashes.drop(subject),
      this.files.drop(subject),
      this.announcements.drop(subject),
    ]);
  }

  /**
   * What follows a player's arrival: the anonymous queues go to the first player; a merged account's
   * waiting queues move here once the server confirms the merge; the
   * session opens; unfinished saves are finished; the queues are sent. Without a player, a guest the
   * server could not make on an earlier launch is tried again.
   */
  private async settle(): Promise<void> {
    if (this.stopped) return;
    const player = this.identity.player;
    if (!player) {
      if ((await this.identity.meta()).guestRequest) await this.identity.signInAsGuest().catch(() => undefined);
      return;
    }
    // The launch's announcement read goes beside the rest of the start: nothing waits for it.
    void this.announcements.arrive(player.subject).catch(() => undefined);
    await this.events.move(ANON, player.subject);
    await this.progress.move(ANON, player.subject);
    await this.bugs.move(ANON, player.subject);
    await this.crashes.move(ANON, player.subject);
    await this.settleMerges(player.subject).catch(() => undefined);
    await this.readOptOut().catch(() => undefined);
    await this.licences.ensureLoaded();
    if (this.stopped) return;
    if (this.options.sessions && this.config.moduleOn('sessions')) await this.sessions.start();
    await this.refreshLicences();
    await this.refreshPresence();
    await this.files.resume().catch(() => undefined);
    await this.flush().catch(() => undefined);
    if (this.config.moduleOn('bugReports')) await this.bugs.checkFixed().catch(() => undefined);
    if (this.config.moduleOn('crashReports')) await this.crashes.checkFixed().catch(() => undefined);
  }

  private async settleMerges(subject: string): Promise<void> {
    for (const previous of await this.identity.waitingOwners()) {
      if (previous === subject || !PW.test(previous)) {
        await this.identity.forgetWaitingOwner(previous);
        continue;
      }
      const answer = await this.api.player('/v1/me/merge-check', { method: 'POST', json: { previousSubject: previous } });
      if (answer.json?.confirmed !== true) continue;
      await this.events.move(previous, subject);
      await this.progress.move(previous, subject);
      await this.bugs.move(previous, subject);
      await this.crashes.move(previous, subject);
      await this.announcements.move(previous, subject);
      await this.identity.forgetWaitingOwner(previous);
      const settled: MergeSettled = { previousSubject: previous, waitingSaves: await this.files.waitingFor(previous) };
      for (const listener of this.mergeListeners) {
        try {
          listener(settled);
        } catch {
          // the app's listener
        }
      }
    }
  }

  // ── Telemetry ─────────────────────────────────────────────────────────────

  /**
   * Records an event (a family or the app's own type). Nothing is made when its module is off, the
   * owner switched this build's telemetry off, or the player turned statistics off. Returns whether
   * the event was kept.
   */
  track<F extends Family>(type: F, data: FamilyData[F], options?: TrackOptions): boolean;
  track(type: string, data?: Record<string, unknown>, options?: TrackOptions): boolean;
  track(type: string, data?: Record<string, unknown>, options: TrackOptions = {}): boolean {
    if (!EVENT_TYPE.test(type)) throw new TypeError(`"${type}" is not an event type (a lowercase letter, then lowercase letters, digits and _; at most 64)`);
    if (!this.telemetryAllowed(moduleOfEventType(type))) return false;
    const sessionId = this.sessions.session?.id;
    const made = this.events.add({
      type,
      ...(sessionId ? { sessionId } : {}),
      ...(options.schemaVersion !== undefined ? { schemaVersion: options.schemaVersion } : {}),
      ...(options.position ? { position: options.position } : {}),
      ...(data && Object.keys(data).length ? { data } : {}),
    });
    this.bugs.noteEvent(made);
    this.crashes.noteEvent(made);
    return true;
  }

  private telemetryAllowed(module: Module): boolean {
    if (this.optedOut) return false;
    if (this.config.switchForBuild()) return false;
    return this.config.moduleOn(module);
  }

  /** Levels: the SDK adds the attempt, its times and deaths. Levels and deaths are for games only (nothing happens in an app). */
  readonly level = {
    start: async (level: LevelRef) => {
      if (this.options.game) await this.levels.start(level);
    },
    complete: (score?: number) => {
      if (this.options.game) this.levels.finish('complete', { score });
    },
    fail: (score?: number) => {
      if (this.options.game) this.levels.finish('fail', { score });
    },
    quit: () => {
      if (this.options.game) this.levels.finish('quit');
    },
    checkpoint: (name: string) => {
      if (this.options.game) this.levels.checkpoint(name);
    },
    restart: async () => {
      if (this.options.game) await this.levels.restart();
    },
  };

  /** A death, counted toward the level in play and told with its place. Games only: false in an app. */
  death(cause: string, extra: { enemy?: string; position?: EventPosition } = {}): boolean {
    if (!this.options.game) return false;
    const place = this.levels.noteDeath();
    return this.track(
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
    if (!this.options.game) return false;
    if (!position || (position.space !== 'world' && position.space !== 'screen') || typeof position.area !== 'string' || !position.area) {
      throw new TypeError('position is {space: world|screen, area, x, y, z?}');
    }
    if (![position.x, position.y, position.z ?? 0].every((n) => typeof n === 'number' && Number.isFinite(n))) throw new TypeError('position x, y and z are finite numbers');
    const seconds = this.positions.due(this.sessions.activeSeconds());
    if (seconds === null) return false;
    const place = this.levels.inPlay;
    return this.track(
      'position_sample',
      { seconds, ...(place?.world ? { world: place.world } : {}), ...(place?.level ? { level: place.level } : {}) },
      { position },
    );
  }

  /** An error the game caught, as the errors family tells it. */
  error(err: unknown, extra: { kind?: FamilyData['error']['kind']; fingerprint?: string; handled?: boolean } = {}): boolean {
    const message = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    this.bugs.log(`error ${message}`);
    this.crashes.log(`error ${message}`);
    const place = this.levels.inPlay;
    return this.track('error', {
      kind: extra.kind ?? 'exception',
      message: message.slice(0, 500),
      ...(extra.fingerprint ? { fingerprint: extra.fingerprint.slice(0, 100) } : {}),
      handled: extra.handled ?? true,
      ...(place?.world ? { world: place.world } : {}),
      ...(place?.level ? { level: place.level } : {}),
    });
  }

  // ── Bug reports ───────────────────────────────────────────────────────────

  /**
   * A bug report from the player (the categories are a fixed menu). The SDK adds the platform, build,
   * device, language, level in play, frame rate, the last 50 events and the log lines. The report is
   * kept on this device first and sent when it can be, its screenshot right after it; a player sends at
   * most 5 an hour and 20 a day in an app (more wait with `too_many_reports`). Refused at once when the
   * owner turned bug reports off (`module_disabled`) or the input can never be taken (`invalid_request`).
   */
  async reportBug(input: BugReportInput): Promise<{ reportId: string }> {
    if (!this.config.moduleOn('bugReports')) throw new KrtuworksError('module_disabled', 'Bug reports are off in this app.', 403);
    const made = await this.bugs.report(input, this.levelLabel());
    this.scheduleFlush();
    return made;
  }

  /** The level in play as a report names it (`world/level/part`). */
  private levelLabel(): string | null {
    const place = this.levels.inPlay;
    return place ? [place.world, place.level, place.part].filter(Boolean).join('/') : null;
  }

  /** A line for the log of the next bug or crash report (kept in memory; sent only inside a report, a crash's only with statistics on). */
  log(message: string): void {
    this.bugs.log(message);
    this.crashes.log(message);
  }

  // ── Crash reports ─────────────────────────────────────────────────────────

  /**
   * An error the game caught but wants seen as a crash (`handled` true by default). Errors the page does
   * not catch are reported by the SDK itself (`captureCrashes`). The crash (its type, message, stack,
   * device, memory, build) always goes; the level, place, last events and log lines, the picture and the
   * frames only while the player's statistics are on. Kept on this device first and sent when it can be;
   * null when the crashReports module is off, the same crash came less than a minute ago, or 50 wait.
   */
  async reportCrash(error: unknown, input: CrashReportInput = {}): Promise<{ reportId: string } | null> {
    const made = await this.crashes.capture(error, { ...input, handled: input.handled ?? true });
    if (made) this.scheduleFlush();
    return made;
  }

  /** The crash issues the player ran into in this app, newest first, with the build a fix shipped in. */
  async myCrashes(): Promise<CrashIssueView[]> {
    return this.crashes.mine();
  }

  /** Called for each crash issue of the player fixed since the app last looked: the game may tell them "fixed in <fixedIn>". */
  onCrashFixed(listener: (issue: CrashIssueView) => void): () => void {
    return this.crashes.onFixed(listener);
  }

  /**
   * How the last launch ended when it ended without closing in front of the player (the tab crashed or
   * was killed): the game may ask "what happened?" (reportBug with category CRASH) or, on a crash loop,
   * start in a safe mode. Null after a clean end.
   */
  get crashedLastTime(): CrashedLastTime | null {
    return this.crashes.crashedLastTime();
  }

  /** The player's bug reports in this app, newest first, with their status and the build a fix shipped in. */
  async myBugReports(): Promise<BugReportView[]> {
    return this.bugs.mine();
  }

  /**
   * Called for each of the player's reports that was fixed since the app last looked (at a player's
   * arrival, and on myBugReports): the game may tell the player "fixed in <fixedIn>".
   */
  onBugFixed(listener: (report: BugReportView) => void): () => void {
    return this.bugs.onFixed(listener);
  }

  /**
   * Reports another player's profile picture: `subject` is the id your app knows them by (another
   * player of this app, e.g. from your game server), the reason one of AVATAR_REPORT_REASONS, an
   * optional note of at most 300 characters. Krtuworks reviews it; the reporter is never told an
   * outcome. Once per player and picture (again answers `already: true`), at most 10 a day
   * (`too_many_reports`). Needs a connection: nothing waits on this device.
   */
  async reportAvatar(subject: string, reason: AvatarReportReason, note?: string): Promise<{ already: boolean }> {
    const { path, json } = avatarReportBody(subject, reason, note);
    const answer = await this.api.player(path, { method: 'POST', json });
    return { already: (answer.json as { already?: unknown } | null)?.already === true };
  }

  /** The player's statistics choice in this app (on by default). Off: no event is made or kept. */
  async getTelemetryOptOut(): Promise<boolean> {
    await this.readOptOut();
    return this.optedOut;
  }

  async setTelemetryOptOut(optedOut: boolean): Promise<void> {
    const key = this.optOutKey();
    const answer = await this.api.player('/v1/me/telemetry-opt-out', { method: 'PUT', json: { optedOut } });
    const version = typeof answer.json?.consentVersion === 'number' ? answer.json.consentVersion : null;
    this.optOutTurn += 1;
    // The choice is the player's who made it: one who signed in meanwhile keeps their own.
    if (this.optOutKey() === key) {
      this.optedOut = optedOut;
      this.consentKnown = true;
      this.consentVersion = version;
    }
    // A new stamp beside the choice tells every read begun before it (in any tab) that it is stale.
    await withLock(`${key}:lock`, async () => {
      await this.store.set(key, optedOut);
      await this.store.set(`${key}:version`, version);
      await this.store.set(`${key}:stamp`, uuidV4());
    });
    this.crashes.applySettings();
  }

  private optOutKey(): string {
    return `krtu:${this.options.clientId}:optout:${this.identity.player?.subject ?? ANON}`;
  }

  /** The frame sequence follows the player's choice: it runs only while their statistics are on. */
  private async readOptOut(): Promise<void> {
    try {
      await this.readOptOutOnce();
    } finally {
      this.crashes.applySettings();
    }
  }

  private async readOptOutOnce(): Promise<void> {
    const key = this.optOutKey();
    const turn = (this.optOutTurn += 1);
    // Another player came in, the choice was set, or a newer read started while this one waited: it is not theirs.
    const current = () => this.optOutKey() === key && this.optOutTurn === turn;
    const stamp = await this.store.get<string>(`${key}:stamp`);
    const kept = await this.store.get<boolean>(key);
    const keptVersion = await this.store.get<number | null>(`${key}:version`);
    if (!current()) return;
    // A player with nothing kept on this device is on until the server says otherwise (and counts in no announcement statistics).
    this.optedOut = kept ?? false;
    this.consentKnown = kept !== undefined;
    this.consentVersion = typeof keptVersion === 'number' ? keptVersion : null;
    if (!this.identity.player) return;
    const answer = await this.api.player('/v1/me/telemetry-opt-out');
    if (!current()) return;
    const optedOut = answer.json?.optedOut === true;
    const version = typeof answer.json?.consentVersion === 'number' ? answer.json.consentVersion : null;
    // Saves of the choice take turns in one lock across this device's tabs; each comes back to its stamp first.
    await withLock(`${key}:lock`, async () => {
      if (!current()) return;
      if ((await this.store.get<string>(`${key}:stamp`)) !== stamp) {
        // A choice was set (here or in another tab) after this read began: that choice stands.
        const newer = await this.store.get<boolean>(key);
        const newerVersion = await this.store.get<number | null>(`${key}:version`);
        if (current()) {
          this.optedOut = newer ?? optedOut;
          this.consentKnown = true;
          this.consentVersion = typeof newerVersion === 'number' ? newerVersion : version;
        }
        return;
      }
      this.optedOut = optedOut;
      this.consentKnown = true;
      this.consentVersion = version;
      await this.store.set(key, optedOut);
      await this.store.set(`${key}:version`, version);
    });
  }

  // ── Progress ──────────────────────────────────────────────────────────────

  /** Adds to a SUM stat. Kept on the device until the server has it; never lost, never counted twice. */
  async incrementStat(key: string, by = 1): Promise<void> {
    await this.progress.report('add', key, by);
    this.scheduleFlush();
  }

  /** Reports a value to a MAX, MIN or LATEST stat. */
  async setStat(key: string, value: number): Promise<void> {
    await this.progress.report('set', key, value);
    this.scheduleFlush();
  }

  /**
   * Submits the player's score to a leaderboard (a whole number below 10^15; `details` 1-64 bytes the game
   * keeps with it). Kept on the device until the server has it, like a stat; the server decides what the
   * board keeps (KEEP_BEST or FORCE_UPDATE) and mirrors to the platform itself.
   */
  async submitScore(key: string, value: number, options: { details?: Uint8Array } = {}): Promise<void> {
    await this.progress.submitScore(key, value, options.details);
    this.scheduleFlush();
  }

  async unlockAchievement(key: string): Promise<void> {
    await this.progress.unlock(key);
    this.scheduleFlush();
    await this.remindLinking('first_achievement').catch(() => undefined);
  }

  /** The app's stats and achievements with the player's values (names in the SDK's locale where the app has them). */
  async getProgress(): Promise<ProgressView> {
    const answer = await this.api.player('/v1/me/progress', { query: { locale: this.options.locale } });
    const view = answer.json as unknown as ProgressView;
    await this.progress.learnKinds(view.stats ?? []);
    return view;
  }

  /** The app's leaderboards with the player's own score and rank (names in the SDK's locale where the app has them). */
  async getLeaderboards(options: { locale?: string } = {}): Promise<LeaderboardsView> {
    const answer = await this.api.player('/v1/me/leaderboards', { query: { locale: options.locale ?? this.options.locale } });
    const view = answer.json as unknown as LeaderboardsView;
    await this.progress.learnBoards(view.leaderboards ?? []);
    return view;
  }

  /** A leaderboard's rows in its order: from `offset`, or the window around the player. */
  async getLeaderboardEntries(key: string, options: LeaderboardEntriesOptions = {}): Promise<LeaderboardEntriesView> {
    const answer = await this.api.player(`/v1/leaderboards/${encodeURIComponent(key)}/entries`, {
      query: { scope: options.scope, limit: options.limit, offset: options.offset },
    });
    return answer.json as unknown as LeaderboardEntriesView;
  }

  /**
   * Lines achievements up with a platform's: unlocks here what the platform has, answers what to unlock
   * there (`toPlatform`) and what support took back here that the platform still has (`toClear`). The open
   * session goes with it: the server mirrors only with the platform account the session proved (Steam:
   * required, `409 platform_link_mismatch {state}` when that account is not mirrored for this player).
   */
  async syncPlatformAchievements(unlocked: string[]): Promise<{ unlockedHere: string[]; toPlatform: string[]; toClear: string[] }> {
    const session = this.sessions.session ?? (this.options.sessions && this.config.moduleOn('sessions') ? await this.sessions.open() : null);
    const answer = await this.api.player('/v1/me/progress/platform-sync', {
      method: 'POST',
      json: { platform: this.options.platform, build: this.options.build, unlocked, ...(session ? { sessionId: session.id } : {}) },
    });
    return {
      unlockedHere: (answer.json?.unlockedHere as string[]) ?? [],
      toPlatform: (answer.json?.toPlatform as string[]) ?? [],
      toClear: (answer.json?.toClear as string[]) ?? [],
    };
  }

  /** Progress the server refused for good (a retired stat, a wrong value): for the game's own diagnostics. */
  get progressRefusals() {
    return [...this.progress.refusals];
  }

  // ── What the player owns (the game and its DLCs) ──────────────────────────

  /** Only a Steam game has licences the server reads from the platform today; a launch asks for them once the player is here. */
  private async refreshLicences(): Promise<void> {
    if (this.options.game && this.options.platform === 'STEAM') await this.licences.refresh().catch(() => undefined);
  }

  /**
   * The player's licences as the server last said them (kept on this device, so the last answer of an
   * earlier launch is here when the server cannot be reached): the game (`sku` base) first, then the
   * DLCs. `checked` marks what the server confirmed with the platform in this launch. Empty for an app
   * that is not a game.
   */
  entitlements(): Entitlement[] {
    return this.options.game ? this.licences.list() : [];
  }

  /** Asks the server for the stored licences now (`GET /v1/me/entitlements`) and keeps the answer. Throws when the server cannot be reached. */
  async refreshEntitlements(): Promise<Entitlement[]> {
    return this.options.game ? this.licences.refresh() : [];
  }

  /**
   * Whether the player owns the DLC with this product key: what the server confirmed with the platform
   * in this launch; else the last answer the server gave (a browser has no platform client of its own
   * to ask). False for an unknown key and for an app that is not a game.
   */
  ownsDlc(key: string): boolean {
    return this.options.game && this.licences.ownsDlc(key);
  }

  // ── Rich presence ─────────────────────────────────────────────────────────

  private presenceOn(): boolean {
    return this.options.game && this.config.moduleOn('presence');
  }

  private async refreshPresence(): Promise<void> {
    if (this.presenceOn()) await this.presence.refresh().catch(() => undefined);
  }

  /**
   * Shows what the player is doing (a state the owner declared on the console, with its parameters).
   * Never throws for the reasons in the result. A browser has no platform presence to write, so a call
   * that passes every rule answers `no_platform`. `LEVEL` and `SESSION_MINUTES` fill themselves when
   * the state declares them and the call does not give them.
   */
  async setPresence(key: string, params: Record<string, string | number> = {}): Promise<PresenceResult> {
    if (!this.options.game) return { applied: false, reason: 'not_game' };
    if (!this.config.moduleOn('presence')) return { applied: false, reason: 'module_disabled' };
    const reason = this.presence.check(
      key,
      params,
      { LEVEL: () => this.levels.inPlay?.level ?? null, SESSION_MINUTES: () => String(Math.floor(this.sessions.sessionActiveSeconds() / 60)) },
      (line) => this.bugs.log(line),
    );
    return { applied: false, reason: reason ?? 'no_platform' };
  }

  /** Takes the shown presence away. A browser shows none, so there is nothing to clear. */
  clearPresence(): void {}

  /** Tells the platform the player's party (`null` leaves it). A browser has no platform presence, so this does nothing. */
  setPresenceGroup(_groupId: string | null, _size?: number): void {}

  /** Whether the player shows their presence; null until the server has said (or when the module is off). */
  presenceVisible(): boolean | null {
    return this.presenceOn() ? this.presence.visible() : null;
  }

  /** The player's choice to show their presence. Throws `module_disabled` when the owner turned presence off. */
  async setPresenceVisible(visible: boolean): Promise<void> {
    if (!this.presenceOn()) throw new KrtuworksError('module_disabled', 'Rich presence is off in this app.', 403);
    await this.presence.setVisible(visible);
  }

  // ── The app's settings, A/B tests, status ─────────────────────────────────

  async refreshConfig(): Promise<void> {
    await this.config.refresh();
    this.setFirstLaunchOffline(false);
    this.announcements.configRead(this.config.moduleOn('announcements'));
    this.applySessionsSwitch();
    this.crashes.applySettings();
    await this.refreshPresence();
  }

  /** The sessions switch as the config has it now, with no new build: on opens the player's session, off ends it. */
  private applySessionsSwitch(): void {
    if (!this.options.sessions || this.stopped) return;
    const on = this.sessionsAllowed();
    // A failed open is tried again when its wait is over.
    if (on && this.identity.player && !this.sessions.session && !this.sessions.retrying) void this.sessions.start();
    // Off ends the session, and also an open still on its way and a retry waiting: nothing opens or beats after it.
    else if (!on) void this.sessions.end();
  }

  /** Whether the app wants a play session now: sessions on in the options, the module on, the build not switched off. */
  private sessionsAllowed(): boolean {
    return this.options.sessions && this.config.moduleOn('sessions') && this.config.switchForBuild()?.mode !== 'ALL';
  }

  /**
   * `first_launch_offline` while the app asks for a first online launch (`firstLaunch: "online"` in
   * krtuworks-config.json) and this very first launch could not reach the server: the game shows "connect
   * to play". It turns `ready` once the server answered. Without that setting it is always `ready`.
   */
  get startup(): 'ready' | 'first_launch_offline' {
    return this.firstLaunchOffline ? 'first_launch_offline' : 'ready';
  }

  /** Called when `startup` changes. */
  onStartupChange(listener: (startup: 'ready' | 'first_launch_offline') => void): () => void {
    this.startupListeners.add(listener);
    return () => this.startupListeners.delete(listener);
  }

  private setFirstLaunchOffline(value: boolean): void {
    if (this.firstLaunchOffline === value) return;
    this.firstLaunchOffline = value;
    for (const listener of this.startupListeners) {
      try {
        listener(this.startup);
      } catch {
        // the app's listener
      }
    }
  }

  /** The server's clock now in milliseconds (the device clock moved by what the last answers said). */
  serverNow(): number {
    return this.clock.serverNow();
  }

  /** A gate screen comes before any announcement: an update, maintenance, the build switched off, a first launch offline. */
  private gateClosed(): boolean {
    const gate = this.gate();
    return gate.updateRequired || gate.maintenance?.enabled === true || gate.switchedOff?.mode === 'ALL' || this.firstLaunchOffline;
  }

  /** The owner's gates for this build: maintenance, a newer minimum version, a switch. */
  gate(): Gate {
    const config = this.config.value?.config;
    const maintenance = config?.maintenance ?? null;
    return {
      maintenance: maintenance ? { enabled: maintenance.enabled === true, message: maintenance.message ?? null } : null,
      updateRequired: typeof config?.minVersion === 'string' ? olderThan(this.options.build, config.minVersion) : false,
      switchedOff: this.config.switchForBuild(),
    };
  }

  /** The modules the owner left on (all of them until the config says otherwise; in an app the game-only ones are off). */
  modules(): Record<Module, boolean> {
    return this.config.modules();
  }

  /** The player's A/B groups; their values take over the config's (`value`). */
  async refreshExperiments(): Promise<Array<{ key: string; configKey: string; group: string; value: unknown }>> {
    const subject = this.identity.player?.subject ?? null;
    const answer = await this.api.player('/v1/me/experiments');
    const list = (answer.json?.experiments as Array<{ key: string; configKey: string; group: string; value: unknown }>) ?? [];
    // Another player came in while the answer was on its way: their groups are not these.
    if ((this.identity.player?.subject ?? null) === subject) this.experiments = new Map(list.map((e) => [e.configKey, e.value]));
    return list;
  }

  /** A remote config value, the player's A/B group's when one varies it (only while the A/B module is on). */
  value<T = unknown>(key: string, fallback?: T): T | undefined {
    if (this.experiments.has(key) && this.config.moduleOn('abTests')) return this.experiments.get(key) as T;
    return this.config.get<T>(key, fallback);
  }

  async getStatus(): Promise<Record<string, unknown>> {
    const answer = await this.api.player('/v1/me/status', { query: { platform: this.options.platform } });
    return answer.json ?? {};
  }

  // ── The player's card ─────────────────────────────────────────────────────

  async getProfile(): Promise<{ fields: Record<string, string | number | boolean>; updatedAt: string | null }> {
    const answer = await this.api.player('/v1/me/profile');
    return { fields: (answer.json?.fields as Record<string, string | number | boolean>) ?? {}, updatedAt: (answer.json?.updatedAt as string | null) ?? null };
  }

  /** Writes the named fields of the player's card (null clears one). */
  async updateProfile(fields: Record<string, string | number | boolean | null>): Promise<{ fields: Record<string, string | number | boolean>; updatedAt: string | null }> {
    const answer = await this.api.player('/v1/me/profile', { method: 'PUT', json: { fields, platform: this.options.platform, build: this.options.build } });
    return { fields: (answer.json?.fields as Record<string, string | number | boolean>) ?? {}, updatedAt: (answer.json?.updatedAt as string | null) ?? null };
  }

  // ── A guest's own account (no e-mail, no account site: the device key proves it) ──

  private async guestCall(path: string, purpose: 'delete' | 'cancel_deletion' | 'export_download', extra: Record<string, string> = {}): Promise<Record<string, unknown>> {
    const assertion = await this.identity.guestProof(purpose);
    const { body, headers } = form({ client_id: this.options.clientId, assertion, ...extra });
    const answer = await send(this.fetchFn, this.clock, `${this.options.idOrigin}${path}`, { method: 'POST', headers, body });
    if (answer.status >= 400) throw errorOf(answer);
    return answer.json ?? {};
  }

  /** Asks to delete this guest account (90 days; signing in as the guest is then only for cancelling or the data copy). */
  async requestGuestDeletion(): Promise<{ deletionDate: string }> {
    await this.flush().catch(() => undefined);
    const answer = await this.guestCall('/v1/guest/deletion', 'delete', { confirm: 'true' });
    this.sessions.close();
    return { deletionDate: String(answer.deletionDate) };
  }

  async cancelGuestDeletion(): Promise<{ status: string }> {
    const answer = await this.guestCall('/v1/guest/deletion/cancel', 'cancel_deletion');
    return { status: String(answer.status) };
  }

  /** The guest's data copy: asks for a new one with `request`; a ready copy comes with a 15-minute download address. */
  async guestDataExport(options: { request?: boolean } = {}): Promise<Record<string, unknown>> {
    return this.guestCall('/v1/guest/data-export', 'export_download', options.request ? { request: 'true' } : {});
  }

  // ── "Link a Krtuworks ID" for guests ───────────────────────

  /**
   * Called at the moments a guest has something to lose (the first achievement, the first save, a while
   * of play) when the app's `linkReminder` setting says it is time: the game shows its own prompt and,
   * if the player agrees, calls `signIn()`. Remote config `linkReminder`: `{ enabled, afterMinutes, everyDays }`
   * (default on, 30 minutes, every 3 days).
   */
  onLinkReminder(listener: (reason: LinkReminderReason) => void): () => void {
    this.reminderListeners.add(listener);
    return () => this.reminderListeners.delete(listener);
  }

  private async remindLinking(reason: LinkReminderReason): Promise<void> {
    const player = this.identity.player;
    if (player?.kind !== 'guest' || !this.reminderListeners.size) return;
    const setting = (this.config.get<{ enabled?: boolean; afterMinutes?: number; everyDays?: number }>('linkReminder') ?? {}) as {
      enabled?: boolean;
      afterMinutes?: number;
      everyDays?: number;
    };
    if (setting.enabled === false) return;
    const key = `krtu:${this.options.clientId}:linkReminder:${player.subject}`;
    const state = (await this.store.get<LinkReminderState>(key)) ?? { shownAt: null, achievement: false, save: false, playSeconds: 0 };
    const active = this.sessions.activeSeconds();
    state.playSeconds += Math.max(0, active - this.countedActive);
    this.countedActive = active;
    let due = false;
    if (reason === 'first_achievement' && !state.achievement) due = state.achievement = true;
    if (reason === 'first_save' && !state.save) due = state.save = true;
    if (reason === 'play_time') due = state.playSeconds >= (setting.afterMinutes ?? 30) * 60;
    const quietMs = (setting.everyDays ?? 3) * 86_400_000;
    const show = due && (state.shownAt === null || Date.now() - state.shownAt >= quietMs);
    if (show) state.shownAt = Date.now();
    await this.store.set(key, state);
    if (!show) return;
    for (const listener of this.reminderListeners) {
      try {
        listener(reason);
      } catch {
        // the app's listener
      }
    }
  }

  // ── Sending ───────────────────────────────────────────────────────────────

  private flushSoon: ReturnType<typeof setTimeout> | null = null;

  private scheduleFlush(): void {
    this.flushSoon ??= setTimeout(() => {
      this.flushSoon = null;
      void this.flush().catch(() => undefined);
    }, 2000);
    (this.flushSoon as { unref?: () => void }).unref?.();
  }

  private flushing: Promise<SendResult> | null = null;

  /**
   * Sends what waits: progress first (it must not wait behind telemetry), then crash and bug reports, then events.
   * One send at a time: a call made while one runs gets that one's result.
   */
  async flush(): Promise<SendResult> {
    this.flushing ??= this.send().finally(() => {
      this.flushing = null;
    });
    return this.flushing;
  }

  private async send(): Promise<SendResult> {
    this.sessions.ensure();
    await this.remindLinking('play_time').catch(() => undefined);
    const progress = await this.progress.flush();
    const blocked = this.config.switchForBuild()?.mode === 'ALL';
    const crashes = blocked ? { sent: 0, dropped: [], stoppedBy: 'switched_off' } : await this.crashes.flush();
    const bugs = blocked ? { sent: 0, dropped: [], stoppedBy: 'switched_off' } : await this.bugs.flush();
    const events = blocked ? { sent: 0, rejected: [], stoppedBy: 'switched_off' } : await this.events.flush({ errorsOn: this.config.moduleOn('errors') });
    const announcements = blocked ? { sent: 0, stoppedBy: 'switched_off' } : await this.announcements.flush();
    return { progress, crashes, bugs, events, announcements };
  }

  /** @internal The validator's round: a session opened, kept alive once and ended, every step answered. */
  async sessionRound(): Promise<void> {
    await this.sessions.round();
  }

  /** What waits on this device for the signed-in player (or the anonymous queue). */
  async waiting(): Promise<{ events: number; progress: number; bugReports: number; crashReports: number; announcementEvents: number }> {
    const owner = this.identity.player?.subject ?? ANON;
    return {
      events: await this.events.size(owner),
      progress: await this.progress.waiting(owner),
      bugReports: await this.bugs.waiting(),
      crashReports: await this.crashes.waiting(),
      announcementEvents: await this.announcements.waiting(),
    };
  }

  private watchPage(): void {
    if (typeof document === 'undefined' || typeof window === 'undefined') return;
    // A page opened in a background tab is not in use until it is shown.
    this.sessions.setForeground(document.visibilityState === 'visible');
    this.crashes.setForeground(document.visibilityState === 'visible');
    const visibility = () => {
      const visible = document.visibilityState === 'visible';
      this.sessions.setForeground(visible);
      this.crashes.setForeground(visible);
      if (!visible) {
        void this.events.persist().catch(() => undefined);
        void this.files.flushWrites().catch(() => undefined);
      } else {
        this.announcements.foreground();
      }
    };
    // A page kept in the back-forward cache may come back mid-level: its attempt stays open (one never back is not
    // told as a quit); a page that goes for good quits the level in play.
    const pagehide = (event: PageTransitionEvent) => {
      this.sessions.setForeground(false);
      // A page kept in the cache may come back; one that goes for good ended cleanly.
      if (event.persisted) this.crashes.setForeground(false);
      else void this.crashes.end().catch(() => undefined);
      if (!event.persisted) this.levels.finish('quit');
      void this.events.persist().catch(() => undefined);
      void this.files.flushWrites().catch(() => undefined);
      void this.sessions.end();
    };
    // Back from the back-forward cache: the game goes on where it was, so a session opens again (pagehide ended the last one).
    const pageshow = (event: PageTransitionEvent) => {
      if (!event.persisted || this.stopped) return;
      this.sessions.setForeground(document.visibilityState === 'visible');
      this.crashes.setForeground(document.visibilityState === 'visible');
      if (this.identity.player && this.options.sessions && this.config.moduleOn('sessions')) void this.sessions.start();
      void this.refreshConfig().catch(() => undefined);
      void this.flush().catch(() => undefined);
    };
    const online = () => {
      this.events.resetBackoff();
      this.progress.resetBackoff();
      this.bugs.resetBackoff();
      this.crashes.resetBackoff();
      this.sessions.ensure(true);
      void this.refreshConfig().catch(() => undefined);
      void this.flush().catch(() => undefined);
    };
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('pagehide', pagehide);
    window.addEventListener('pageshow', pageshow);
    window.addEventListener('online', online);
    this.detach.push(
      () => document.removeEventListener('visibilitychange', visibility),
      () => window.removeEventListener('pagehide', pagehide),
      () => window.removeEventListener('pageshow', pageshow),
      () => window.removeEventListener('online', online),
    );
  }

  /** Waits for the work that follows a player's arrival (tests, or a game that wants to know it is done). */
  async ready(): Promise<void> {
    await this.settling;
  }

  /** Stops the SDK: the level in play ends as a quit, the session ends, what waits is written to the store. */
  async shutdown(): Promise<void> {
    this.stopped = true;
    for (const t of [this.flushTimer, this.configTimer]) if (t) clearInterval(t);
    if (this.flushSoon) clearTimeout(this.flushSoon);
    for (const off of this.detach.splice(0)) off();
    this.announcements.stop();
    this.levels.finish('quit');
    await this.files.flushWrites().catch(() => undefined);
    await this.events.persist();
    await this.crashes.end().catch(() => undefined);
    await this.sessions.end();
  }
}

