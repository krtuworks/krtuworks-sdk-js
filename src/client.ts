import type { Announcements } from './announcements.js';
import type { Ads, PlatformLinks } from './platform.js';
import { syncAchievements } from './platform.js';
import { reportAvatar, type AvatarReportReason } from './avatarReports.js';
import type { MergeSettled } from './arrival.js';
import type { BugReportInput, BugReportView } from './bugs.js';
import type { CrashedLastTime, CrashIssueView, CrashReportInput } from './crashes.js';
import type { AppType, KrtuworksOptions, Module, ResolvedOptions } from './config.js';
import { KrtuworksError } from './errors.js';
import type { EventPosition, TrackOptions } from './events.js';
import type { Family, FamilyData } from './families.js';
import type { Files } from './files.js';
import type { StudioServer } from './studioServer.js';
import type { IdentityChange, Player } from './identity.js';
import type { Economy } from './economy.js';
import type { LeaderboardEntriesOptions, LeaderboardEntriesView, LeaderboardPeriodsView, LeaderboardsView } from './leaderboards.js';
import type { LinkReminderReason } from './linkReminder.js';
import type { Entitlement } from './entitlements.js';
import { createParts, type Parts } from './parts.js';
import type { PresenceResult } from './presence.js';
import type { LevelRef } from './progression.js';
import { readProgress, type ProgressView } from './progress.js';
import { gateOf, type Gate, type RemoteConfig } from './remoteConfig.js';
import type { SendResult } from './sending.js';

const FLUSH_MS = 30_000;
const CONFIG_MS = 5 * 60_000;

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
  private readonly p: Parts;
  /**
   * The player's economy in this app: inventory, catalog, purchases and currency fills. A web game reads and
   * fills; it cannot start a real-money purchase (that needs a platform session, Steam, a browser cannot prove).
   */
  readonly economy: Economy;
  /** The platform accounts the player mirrors with in this app, and the player's answer about them. */
  readonly platformLinks: PlatformLinks;
  /** Whether this player is shown ads (read only; a web game shows none itself). */
  readonly ads: Ads;
  /**
   * The app's announcements: the window's pages at a cold launch, the "Announcements" section, the unread badge
   * and what the player did with them (queued on the device, sent with the rest).
   */
  readonly announcements: Announcements;
  /** What the game hands its own server: the narrow player token, calls that carry it, the device proof and the licence proof. */
  readonly studioServer: StudioServer;
  private flushTimer: ReturnType<typeof setInterval> | null = null;
  private configTimer: ReturnType<typeof setInterval> | null = null;
  private readonly detach: Array<() => void> = [];

  private constructor(options: KrtuworksOptions) {
    const p = createParts(options);
    this.p = p;
    this.options = p.options;
    this.config = p.config;
    this.files = p.files;
    this.economy = p.economy;
    this.platformLinks = p.platformLinks;
    this.ads = p.ads;
    this.announcements = p.announcements;
    this.studioServer = p.studioServer;
  }

  /** Makes the SDK ready: the player and the remote config this device kept, then the server in the background. */
  static async initialize(options: KrtuworksOptions): Promise<Krtuworks> {
    const krtu = new Krtuworks(options);
    const p = krtu.p;
    await p.lifecycle.load();
    await p.config.load();
    await p.presence.load();
    await p.licences.load();
    krtu.detach.push(p.lifecycle.listen());
    await p.crashes.start();
    krtu.detach.push(...p.page.attach());
    krtu.flushTimer = setInterval(() => void krtu.flush().catch(() => undefined), FLUSH_MS);
    krtu.configTimer = setInterval(() => void krtu.refreshConfig().catch(() => undefined), CONFIG_MS);
    for (const t of [krtu.flushTimer, krtu.configTimer]) (t as { unref?: () => void }).unref?.();
    if (krtu.options.firstLaunch === 'online' && !p.identity.player && !p.config.value) {
      // The very first launch: no player and no config ever kept. Whether the server can be reached is told before the game goes on.
      await krtu.refreshConfig().catch((err: unknown) => {
        if (err instanceof KrtuworksError && err.status === 0) p.startState.setOffline(true);
      });
    } else {
      void krtu.refreshConfig().catch(() => undefined);
    }
    p.lifecycle.begin();
    return krtu;
  }

  // ── Who plays ─────────────────────────────────────────────────────────────

  get player(): Player | null {
    return this.p.identity.player;
  }

  /** GAME, MOBILE_APP, WEB_APP or DESKTOP_APP, from krtuworks-config.json. */
  get appType(): AppType {
    return this.options.type;
  }

  onIdentityChange(listener: (change: IdentityChange) => void): () => void {
    return this.p.identity.onChange(listener);
  }

  /** Called when a merged account's waiting queues moved to the signed-in player (after the server confirmed). */
  onMergeSettled(listener: (merge: MergeSettled) => void): () => void {
    return this.p.arrival.onMergeSettled(listener);
  }

  /** Plays as a guest on this device; a new guest needs the age screen's answers. */
  async signInAsGuest(input: { birthDate?: string; acceptedTerms?: string } = {}): Promise<Player> {
    return this.p.identity.signInAsGuest(input);
  }

  /**
   * Starts again as a new guest after `signInAsGuest` was refused with `device_key_refused` (the server would not open this device's guest and the
   * player chose to leave it): the device's key is dropped, the next `signInAsGuest` is a new guest and needs the age screen. The old guest account
   * stays on the server (a Krtuworks ID linked to it still opens it), and what the device kept for it stays on the device.
   * Pass `details.keyThumbprint` and `details.keyAttempt` of that error as `refusedKey` and `refusedAttempt` when the choice was made on a screen that may have stood open while another client
   * moved on: the key is dropped only while the device still holds that key and nothing tried it after that refusal (a guest opened with it, a newer refusal), otherwise nothing changes and the next `signInAsGuest` takes up the guest the device has now.
   * Without them the last refusal this client threw is used.
   */
  async startNewGuest(refusedKey?: string, refusedAttempt?: number): Promise<void> {
    return this.p.identity.startNewGuest(refusedKey, refusedAttempt);
  }

  /** The Krtuworks ID sign-in address (a guest playing here is carried along unless `carryGuest: false`; if the guest cannot be carried, it throws `guest_carry_failed` and nothing starts). */
  async signInUrl(options: { redirectUri?: string; carryGuest?: boolean } = {}): Promise<string> {
    return this.p.identity.beginSignIn(options);
  }

  /** In a browser: goes to the sign-in page. */
  async signIn(options: { redirectUri?: string; carryGuest?: boolean } = {}): Promise<void> {
    const url = await this.signInUrl(options);
    await this.p.events.persist();
    window.location.assign(url);
  }

  /** Finishes the sign-in on the page the player came back to (`location.href` by default). */
  async completeSignIn(callbackUrl?: string | URL): Promise<Player> {
    const url = callbackUrl ?? (typeof window === 'undefined' ? undefined : window.location.href);
    if (!url) throw new TypeError('completeSignIn needs the address the player came back to');
    return this.p.identity.completeSignIn(url);
  }

  /**
   * Sends what is queued, ends the session and forgets the player. Whom it signs out is fixed when it
   * starts: a player who signs in while the queue is being sent stays signed in, with their session.
   */
  async signOut(): Promise<void> {
    await this.p.lifecycle.signOut();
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
    return this.p.telemetry.track(type, data, options);
  }

  /** Levels: the SDK adds the attempt, its times and deaths. Levels and deaths are for games only (nothing happens in an app). */
  readonly level = {
    start: (level: LevelRef) => this.p.levels.start(level),
    complete: (score?: number) => this.p.levels.complete(score),
    fail: (score?: number) => this.p.levels.fail(score),
    quit: () => this.p.levels.quit(),
    checkpoint: (name: string) => this.p.levels.checkpoint(name),
    restart: () => this.p.levels.restart(),
  };

  /** A death, counted toward the level in play and told with its place. Games only: false in an app. */
  death(cause: string, extra: { enemy?: string; position?: EventPosition } = {}): boolean {
    return this.p.levels.death(cause, extra);
  }

  /**
   * Where the player is now: call it as often as the game likes (every frame is fine). At most one
   * `position_sample` goes out per `positionSampleSeconds` of active play, carrying the seconds since the one
   * before, with the level in play. Games only, with the positions module on; returns whether a sample was kept.
   */
  samplePosition(position: EventPosition): boolean {
    return this.p.levels.samplePosition(position);
  }

  /** An error the game caught, as the errors family tells it. */
  error(err: unknown, extra: { kind?: FamilyData['error']['kind']; fingerprint?: string; handled?: boolean } = {}): boolean {
    return this.p.telemetry.error(err, extra);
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
    const made = await this.p.bugs.report(input, this.p.levels.label());
    this.p.sending.schedule();
    return made;
  }

  /** A line for the log of the next bug or crash report (kept in memory; sent only inside a report, a crash's only with statistics on). */
  log(message: string): void {
    this.p.telemetry.log(message);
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
    const made = await this.p.crashes.capture(error, { ...input, handled: input.handled ?? true });
    if (made) this.p.sending.schedule();
    return made;
  }

  /** The crash issues the player ran into in this app, newest first, with the build a fix shipped in. */
  async myCrashes(): Promise<CrashIssueView[]> {
    return this.p.crashes.mine();
  }

  /** Called for each crash issue of the player fixed since the app last looked: the game may tell them "fixed in <fixedIn>". */
  onCrashFixed(listener: (issue: CrashIssueView) => void): () => void {
    return this.p.crashes.onFixed(listener);
  }

  /**
   * How the last launch ended when it ended without closing in front of the player (the tab crashed or
   * was killed): the game may ask "what happened?" (reportBug with category CRASH) or, on a crash loop,
   * start in a safe mode. Null after a clean end.
   */
  get crashedLastTime(): CrashedLastTime | null {
    return this.p.crashes.crashedLastTime();
  }

  /** The player's bug reports in this app, newest first, with their status and the build a fix shipped in. */
  async myBugReports(): Promise<BugReportView[]> {
    return this.p.bugs.mine();
  }

  /**
   * Called for each of the player's reports that was fixed since the app last looked (at a player's
   * arrival, and on myBugReports): the game may tell the player "fixed in <fixedIn>".
   */
  onBugFixed(listener: (report: BugReportView) => void): () => void {
    return this.p.bugs.onFixed(listener);
  }

  /**
   * Reports another player's profile picture: `subject` is the id your app knows them by (another
   * player of this app, e.g. from your game server), the reason one of AVATAR_REPORT_REASONS, an
   * optional note of at most 300 characters. Krtuworks reviews it; the reporter is never told an
   * outcome. Once per player and picture (again answers `already: true`), at most 10 a day
   * (`too_many_reports`). Needs a connection: nothing waits on this device.
   */
  async reportAvatar(subject: string, reason: AvatarReportReason, note?: string): Promise<{ already: boolean }> {
    return reportAvatar(this.p.api, subject, reason, note);
  }

  /** The player's statistics choice in this app (on by default). Off: no event is made or kept. */
  async getTelemetryOptOut(): Promise<boolean> {
    return this.p.consent.get();
  }

  async setTelemetryOptOut(optedOut: boolean): Promise<void> {
    await this.p.consent.set(optedOut);
  }

  // ── Progress ──────────────────────────────────────────────────────────────

  /** Adds to a SUM stat. Kept on the device until the server has it; never lost, never counted twice. */
  async incrementStat(key: string, by = 1): Promise<void> {
    await this.p.progress.report('add', key, by);
    this.p.sending.schedule();
  }

  /** Reports a value to a MAX, MIN or LATEST stat. */
  async setStat(key: string, value: number): Promise<void> {
    await this.p.progress.report('set', key, value);
    this.p.sending.schedule();
  }

  /**
   * Submits the player's score to a leaderboard (a whole number below 10^15; `details` 1-64 bytes the game
   * keeps with it). Kept on the device until the server has it, like a stat; the server decides what the
   * board keeps (KEEP_BEST or FORCE_UPDATE) and mirrors to the platform itself.
   */
  async submitScore(key: string, value: number, options: { details?: Uint8Array } = {}): Promise<void> {
    await this.p.progress.submitScore(key, value, options.details);
    this.p.sending.schedule();
  }

  async unlockAchievement(key: string): Promise<void> {
    await this.p.progress.unlock(key);
    this.p.sending.schedule();
    await this.p.reminder.remind('first_achievement').catch(() => undefined);
  }

  /** The app's stats and achievements with the player's values (names in the SDK's locale where the app has them). */
  async getProgress(): Promise<ProgressView> {
    return readProgress(this.p.api, this.p.progress, this.options.locale);
  }

  /** The app's leaderboards with the player's own score and rank (names in the SDK's locale where the app has them). */
  async getLeaderboards(options: { locale?: string } = {}): Promise<LeaderboardsView> {
    return this.p.leaderboards.list(options);
  }

  /** A leaderboard's rows in its order: from `offset`, or the window around the player. */
  async getLeaderboardEntries(key: string, options: LeaderboardEntriesOptions = {}): Promise<LeaderboardEntriesView> {
    return this.p.leaderboards.entries(key, options);
  }

  /** The finished periods of a board that starts over (a board that never does has none), the latest first. */
  async getLeaderboardPeriods(key: string, options: { limit?: number; offset?: number } = {}): Promise<LeaderboardPeriodsView> {
    return this.p.leaderboards.periods(key, options);
  }

  /**
   * Lines achievements up with a platform's: unlocks here what the platform has, answers what to unlock
   * there (`toPlatform`) and what support took back here that the platform still has (`toClear`). The open
   * session goes with it: the server mirrors only with the platform account the session proved (Steam:
   * required, `409 platform_link_mismatch {state}` when that account is not mirrored for this player).
   */
  async syncPlatformAchievements(unlocked: string[]): Promise<{ unlockedHere: string[]; toPlatform: string[]; toClear: string[] }> {
    const session = await this.p.sessions.currentOrOpen(this.config.moduleOn('sessions'));
    return syncAchievements(this.p.api, this.options, session, unlocked);
  }

  /** Progress the server refused for good (a retired stat, a wrong value): for the game's own diagnostics. */
  get progressRefusals() {
    return [...this.p.progress.refusals];
  }

  // ── What the player owns (the game and its DLCs) ──────────────────────────

  /**
   * The player's licences as the server last said them (kept on this device, so the last answer of an
   * earlier launch is here when the server cannot be reached): the game (`sku` base) first, then the
   * DLCs. `checked` marks what the server confirmed with the platform in this launch. Empty for an app
   * that is not a game.
   */
  entitlements(): Entitlement[] {
    return this.options.game ? this.p.licences.list() : [];
  }

  /** Asks the server for the stored licences now (`GET /v1/me/entitlements`) and keeps the answer. Throws when the server cannot be reached. */
  async refreshEntitlements(): Promise<Entitlement[]> {
    return this.options.game ? this.p.licences.refresh() : [];
  }

  /**
   * Whether the player owns the DLC with this product key: what the server confirmed with the platform
   * in this launch; else the last answer the server gave (a browser has no platform client of its own
   * to ask). False for an unknown key and for an app that is not a game.
   */
  ownsDlc(key: string): boolean {
    return this.options.game && this.p.licences.ownsDlc(key);
  }

  // ── Rich presence ─────────────────────────────────────────────────────────

  /**
   * Shows what the player is doing (a state the owner declared on the console, with its parameters).
   * Never throws for the reasons in the result. A browser has no platform presence to write, so a call
   * that passes every rule answers `no_platform`. `LEVEL` and `SESSION_MINUTES` fill themselves when
   * the state declares them and the call does not give them.
   */
  async setPresence(key: string, params: Record<string, string | number> = {}): Promise<PresenceResult> {
    return this.p.presence.set(key, params);
  }

  /** Takes the shown presence away. A browser shows none, so there is nothing to clear. */
  clearPresence(): void {}

  /** Tells the platform the player's party (`null` leaves it). A browser has no platform presence, so this does nothing. */
  setPresenceGroup(_groupId: string | null, _size?: number): void {}

  /** Whether the player shows their presence; null until the server has said (or when the module is off). */
  presenceVisible(): boolean | null {
    return this.p.presence.visible();
  }

  /** The player's choice to show their presence. Throws `module_disabled` when the owner turned presence off. */
  async setPresenceVisible(visible: boolean): Promise<void> {
    await this.p.presence.setVisible(visible);
  }

  // ── The app's settings, A/B tests, status ─────────────────────────────────

  async refreshConfig(): Promise<void> {
    await this.p.refreshConfig();
  }

  /**
   * `first_launch_offline` while the app asks for a first online launch (`firstLaunch: "online"` in
   * krtuworks-config.json) and this very first launch could not reach the server: the game shows "connect
   * to play". It turns `ready` once the server answered. Without that setting it is always `ready`.
   */
  get startup(): 'ready' | 'first_launch_offline' {
    return this.p.startState.value;
  }

  /** Called when `startup` changes. */
  onStartupChange(listener: (startup: 'ready' | 'first_launch_offline') => void): () => void {
    return this.p.startState.onChange(listener);
  }

  /** The server's clock now in milliseconds (the device clock moved by what the last answers said). */
  serverNow(): number {
    return this.p.clock.serverNow();
  }

  /** The owner's gates for this build: maintenance, a newer minimum version, a switch. */
  gate(): Gate {
    return gateOf(this.config, this.options.build);
  }

  /** The modules the owner left on (all of them until the config says otherwise; in an app the game-only ones are off). */
  modules(): Record<Module, boolean> {
    return this.config.modules();
  }

  /** The player's A/B groups; their values take over the config's (`value`). */
  async refreshExperiments(): Promise<Array<{ key: string; configKey: string; group: string; value: unknown }>> {
    return this.p.experiments.refresh();
  }

  /** A remote config value, the player's A/B group's when one varies it (only while the A/B module is on). */
  value<T = unknown>(key: string, fallback?: T): T | undefined {
    if (this.p.experiments.has(key) && this.config.moduleOn('abTests')) return this.p.experiments.get(key) as T;
    return this.config.get<T>(key, fallback);
  }

  async getStatus(): Promise<Record<string, unknown>> {
    const answer = await this.p.api.player('/v1/me/status', { query: { platform: this.options.platform } });
    return answer.json ?? {};
  }

  // ── The player's card ─────────────────────────────────────────────────────

  async getProfile(): Promise<{ fields: Record<string, string | number | boolean>; updatedAt: string | null }> {
    return this.p.profile.get();
  }

  /** Writes the named fields of the player's card (null clears one). */
  async updateProfile(fields: Record<string, string | number | boolean | null>): Promise<{ fields: Record<string, string | number | boolean>; updatedAt: string | null }> {
    return this.p.profile.update(fields);
  }

  // ── A guest's own account (no e-mail, no account site: the device key proves it) ──

  /** Asks to delete this guest account (90 days; signing in as the guest is then only for cancelling or the data copy). */
  async requestGuestDeletion(): Promise<{ deletionDate: string }> {
    await this.flush().catch(() => undefined);
    const answer = await this.p.guest.requestDeletion();
    this.p.sessions.close();
    return answer;
  }

  async cancelGuestDeletion(): Promise<{ status: string }> {
    return this.p.guest.cancelDeletion();
  }

  /** The guest's data copy: asks for a new one with `request`; a ready copy comes with a 15-minute download address. */
  async guestDataExport(options: { request?: boolean } = {}): Promise<Record<string, unknown>> {
    return this.p.guest.dataExport(options);
  }

  // ── "Link a Krtuworks ID" for guests ───────────────────────

  /**
   * Called at the moments a guest has something to lose (the first achievement, the first save, a while
   * of play) when the app's `linkReminder` setting says it is time: the game shows its own prompt and,
   * if the player agrees, calls `signIn()`. Remote config `linkReminder`: `{ enabled, afterMinutes, everyDays }`
   * (default on, 30 minutes, every 3 days).
   */
  onLinkReminder(listener: (reason: LinkReminderReason) => void): () => void {
    return this.p.reminder.onRemind(listener);
  }

  // ── Sending ───────────────────────────────────────────────────────────────

  /**
   * Sends what waits: progress first (it must not wait behind telemetry), then crash and bug reports, then events.
   * One send at a time: a call made while one runs gets that one's result.
   */
  async flush(): Promise<SendResult> {
    return this.p.sending.flush();
  }

  /** @internal The validator's round: a session opened, kept alive once and ended, every step answered. */
  async sessionRound(): Promise<void> {
    await this.p.sessions.round();
  }

  /** What waits on this device for the signed-in player (or the anonymous queue). */
  async waiting(): Promise<{ events: number; progress: number; bugReports: number; crashReports: number; announcementEvents: number }> {
    return this.p.sending.waiting();
  }

  /** Waits for the work that follows a player's arrival (tests, or a game that wants to know it is done). */
  async ready(): Promise<void> {
    await this.p.lifecycle.ready();
  }

  /** Stops the SDK: the level in play ends as a quit, the session ends, what waits is written to the store. */
  async shutdown(): Promise<void> {
    const p = this.p;
    p.lifecycle.stop();
    for (const t of [this.flushTimer, this.configTimer]) if (t) clearInterval(t);
    p.sending.stop();
    for (const off of this.detach.splice(0)) off();
    p.announcements.stop();
    p.levels.endForGood();
    await p.files.flushWrites().catch(() => undefined);
    await p.events.persist();
    await p.crashes.end().catch(() => undefined);
    await p.sessions.end();
  }
}
