import { Announcements } from './announcements.js';
import { Api } from './api.js';
import { Arrival } from './arrival.js';
import { BugReports } from './bugs.js';
import { Clock } from './clock.js';
import { Consent } from './consent.js';
import { resolveOptions, type KrtuworksOptions, type ResolvedOptions } from './config.js';
import { CrashReports } from './crashes.js';
import { Economy } from './economy.js';
import { Entitlements } from './entitlements.js';
import { EventQueue } from './events.js';
import { Experiments } from './experiments.js';
import { Files } from './files.js';
import { GuestAccount } from './guest.js';
import { Identity } from './identity.js';
import { PageWatch } from './page.js';
import { Leaderboards } from './leaderboards.js';
import { Levels } from './levels.js';
import { Erasure } from './erasure.js';
import { Lifecycle } from './lifecycle.js';
import { LinkReminder } from './linkReminder.js';
import { Ads, PlatformLinks } from './platform.js';
import { platformOf } from './platforms.js';
import { PositionSampler } from './positions.js';
import { ANONYMOUS, queueOwner, type PlayerData } from './playerData.js';
import { Presence, PresenceControl } from './presence.js';
import { Profile } from './profile.js';
import { ProgressionTracker } from './progression.js';
import { ProgressQueue } from './progress.js';
import { RemoteConfig, gateOf } from './remoteConfig.js';
import { Sending } from './sending.js';
import { SessionKeeper } from './sessions.js';
import { StartupState } from './startup.js';
import { StudioServer } from './studioServer.js';
import { ErasedOwners } from './erasedOwners.js';
import { defaultStore, type KrtuStore } from './store.js';
import { Telemetry } from './telemetry.js';

/** Every part of one SDK instance, wired to the ones it needs. The client only calls them. */
export interface Parts {
  options: ResolvedOptions;
  clock: Clock;
  store: KrtuStore;
  /** The fence of the erasure: what is written for an erased owner is dropped. */
  erased: ErasedOwners;
  fetchFn: typeof fetch;
  identity: Identity;
  api: Api;
  config: RemoteConfig;
  events: EventQueue;
  progress: ProgressQueue;
  sessions: SessionKeeper;
  levels: Levels;
  bugs: BugReports;
  crashes: CrashReports;
  presence: PresenceControl;
  licences: Entitlements;
  consent: Consent;
  experiments: Experiments;
  leaderboards: Leaderboards;
  profile: Profile;
  guest: GuestAccount;
  reminder: LinkReminder;
  arrival: Arrival;
  sending: Sending;
  telemetry: Telemetry;
  lifecycle: Lifecycle;
  startState: StartupState;
  files: Files;
  economy: Economy;
  platformLinks: PlatformLinks;
  ads: Ads;
  announcements: Announcements;
  studioServer: StudioServer;
  /** Everything the device keeps for a player: one entry per owner, told when the first player starts, when an account is merged and when one is deleted. */
  owners: PlayerData[];
  /** A game's licences are asked for once the player is here, on a platform whose licences the server reads. */
  refreshLicences: () => Promise<void>;
  /** Reads the remote config and lets what follows it (the first launch's state, announcements, the sessions switch, crash settings, presence) catch up. */
  refreshConfig: () => Promise<void>;
  page: PageWatch;
}

/** Builds the parts of one SDK instance. Each part gets the others it needs as narrow callbacks, read when used. */
export function createParts(options: KrtuworksOptions): Parts {
  const opts = resolveOptions(options);
  const clock = new Clock();
  const erased = new ErasedOwners(opts.clientId);
  const store = erased.guard(options.store ?? defaultStore());
  const fetchFn = options.fetch ?? globalThis.fetch.bind(globalThis);
  const identity = new Identity({ opts, store, fetch: fetchFn, clock });
  erased.onLearned((owner) => void identity.markDeleted(owner).catch(() => undefined));
  const api = new Api(opts, identity, fetchFn, clock);
  const p = { options: opts, clock, store, erased, identity, api, fetchFn } as Parts;
  wireQueues(p, options);
  wireReports(p);
  wireGame(p);
  wireFlow(p);
  p.studioServer = new StudioServer({ opts, identity, store, fetchFn, clock, licenceTicket: options.licenceTicket });
  return p;
}

/** The player of the instance, or null. */
const subjectOf = (p: Parts) => () => p.identity.player?.subject ?? null;
/** The player's subject, or the anonymous owner. */
const ownerOf = (p: Parts) => () => p.identity.player?.subject ?? ANONYMOUS;

/** What is kept on the device and sent to the server: events, progress, licences, the economy, the platform links, the statistics choice. */
function wireQueues(p: Parts, options: KrtuworksOptions): void {
  const { options: opts, store, api, clock } = p;
  const subject = subjectOf(p);
  p.events = new EventQueue({ opts, store, clock, api, subject });
  p.progress = new ProgressQueue({ opts, store, api, subject });
  p.licences = new Entitlements(opts.clientId, store, api, subject);
  p.economy = new Economy(opts.clientId, store, api, subject, options.pendingFillMaxAgeMs, opts.locale ?? null);
  const sessionId = async () => (await p.sessions.currentOrOpen(p.config.moduleOn('sessions')))?.id ?? null;
  p.platformLinks = new PlatformLinks(api, sessionId);
  p.ads = new Ads(api, sessionId, () => p.config.moduleOn('ads'));
  p.startState = new StartupState();
  p.consent = new Consent({ clientId: opts.clientId, store, api, subject, changed: () => p.crashes.applySettings() });
}

/** The session, the remote config, the bug and crash reports, the announcements. */
function wireReports(p: Parts): void {
  const { options: opts, store, api, clock, identity } = p;
  const subject = subjectOf(p);
  p.announcements = new Announcements({
    opts,
    store,
    api,
    clock,
    subject,
    session: () => p.sessions.reference(),
    gateClosed: () => {
      const gate = gateOf(p.config, opts.build);
      return gate.updateRequired || gate.maintenance?.enabled === true || gate.switchedOff?.mode === 'ALL' || p.startState.isOffline;
    },
    moduleInConfig: () => p.config.moduleOn('announcements'),
    consent: () => p.consent.stats,
    sendSoon: () => p.sending.schedule(),
    sendNow: () => void p.sending.flush().catch(() => undefined),
    log: (message) => p.telemetry.log(message),
  });
  const sessionsAllowed = () => opts.sessions && p.config.moduleOn('sessions') && p.config.switchForBuild()?.mode !== 'ALL';
  p.sessions = new SessionKeeper(opts, api, subject, (items) => p.licences.fromSession(items), sessionsAllowed);
  p.config = new RemoteConfig(opts, api, store);
  p.bugs = new BugReports(opts, store, api, ownerOf(p), subject);
  p.crashes = new CrashReports(
    opts,
    store,
    api,
    ownerOf(p),
    () => identity.generation,
    subject,
    () => p.sessions.session?.id ?? null,
    () => p.config.moduleOn('crashReports') && p.config.switchForBuild()?.mode !== 'ALL',
    () => !p.consent.isOff && p.config.switchForBuild()?.mode !== 'TELEMETRY',
    () => p.config.crashSettings(),
    () => p.levels.label(),
  );
}

/** What the player does in the app: presence, link reminders, saves, levels, events, experiments, leaderboards, the card, a guest's account. */
function wireGame(p: Parts): void {
  const { options: opts, store, api, clock, identity } = p;
  const subject = subjectOf(p);
  p.presence = new PresenceControl({
    presence: new Presence(opts.clientId, store, api, subject),
    game: opts.game,
    moduleOn: () => p.config.moduleOn('presence'),
    level: () => p.levels.inPlay?.level ?? null,
    sessionSeconds: () => p.sessions.sessionActiveSeconds(),
    log: (line) => p.bugs.log(line),
  });
  p.reminder = new LinkReminder({
    clientId: opts.clientId,
    store,
    player: () => identity.player,
    setting: () => p.config.get<{ enabled?: boolean; afterMinutes?: number; everyDays?: number }>('linkReminder') ?? {},
    activeSeconds: () => p.sessions.activeSeconds(),
  });
  p.files = new Files(opts, api, store, subject, () => identity.generation, (owner) => p.erased.has(owner), () => void p.reminder.remind('first_save').catch(() => undefined));
  p.levels = new Levels({
    game: opts.game,
    tracker: new ProgressionTracker(store, opts.clientId, ownerOf(p), () => p.sessions.activeSeconds(), (data) => void p.telemetry.track('progression', data)),
    positions: new PositionSampler(opts.positionSampleSeconds),
    activeSeconds: () => p.sessions.activeSeconds(),
    track: (type, data, trackOptions) => p.telemetry.track(type, data, trackOptions),
  });
  p.telemetry = new Telemetry({ events: p.events, sessions: p.sessions, bugs: p.bugs, crashes: p.crashes, consent: p.consent, config: p.config, place: () => p.levels.inPlay });
  p.experiments = new Experiments({ api, subject });
  p.leaderboards = new Leaderboards({ api, locale: opts.locale, learnBoards: (boards) => p.progress.learnBoards(boards) });
  p.profile = new Profile({ api, platform: opts.platform, build: opts.build });
  p.guest = new GuestAccount({ opts, identity, fetchFn: p.fetchFn, clock });
}

/** Sending, a player's arrival, and who plays. */
function wireFlow(p: Parts): void {
  const { options: opts, api, identity } = p;
  p.sending = new Sending({
    ensureSession: () => p.sessions.ensure(),
    remindPlayTime: () => p.reminder.remind('play_time'),
    progress: p.progress,
    crashes: p.crashes,
    bugs: p.bugs,
    events: p.events,
    announcements: p.announcements,
    switchedOff: () => p.config.switchForBuild()?.mode === 'ALL',
    errorsOn: () => p.config.moduleOn('errors'),
    owner: ownerOf(p),
  });
  p.refreshLicences = async () => {
    if (opts.game && platformOf(opts.platform)?.licences) await p.licences.refresh().catch(() => undefined);
  };
  p.refreshConfig = async () => {
    await p.config.refresh();
    p.startState.setOffline(false);
    p.announcements.configRead(p.config.moduleOn('announcements'));
    p.sessions.followSwitch(p.lifecycle.stopped);
    p.crashes.applySettings();
    await p.presence.refresh();
  };
  p.page = new PageWatch({
    sessions: p.sessions,
    crashes: p.crashes,
    persistEvents: () => p.events.persist(),
    flushFileWrites: () => p.files.flushWrites(),
    announcementsForeground: () => p.announcements.foreground(),
    quitLevel: () => p.levels.endForGood(),
    resetBackoff: () => p.sending.resetBackoff(),
    refreshConfig: () => p.refreshConfig(),
    flush: () => p.sending.flush(),
    sessionWanted: () => !!identity.player && opts.sessions && p.config.moduleOn('sessions'),
    stopped: () => p.lifecycle.stopped,
  });
  p.owners = playerOwners(p);
  p.arrival = new Arrival({
    stopped: () => p.lifecycle.stopped,
    identity,
    api,
    announcements: p.announcements,
    owners: p.owners,
    bugs: p.bugs,
    crashes: p.crashes,
    files: p.files,
    licences: p.licences,
    readConsent: () => p.consent.read(),
    sessionsOn: () => opts.sessions && p.config.moduleOn('sessions'),
    startSession: () => p.sessions.start(),
    refreshLicences: () => p.refreshLicences(),
    refreshPresence: () => p.presence.refresh(),
    flush: () => p.sending.flush(),
    moduleOn: (module) => p.config.moduleOn(module),
  });
  p.lifecycle = new Lifecycle({
    identity,
    sessions: p.sessions,
    announcements: p.announcements,
    sessionsOn: () => opts.sessions && p.config.moduleOn('sessions'),
    flush: () => p.sending.flush(),
    forgetPlayer: () => forgetPlayer(p),
    erasure: new Erasure({ clientId: opts.clientId, store: p.store, fence: (subject) => p.erased.fence(subject), owners: p.owners, playing: () => identity.player?.subject ?? null, identity }),
    sweepErased: () => p.erased.sweep(),
    resetBackoff: () => p.sending.resetBackoff(),
    settle: () => p.arrival.settle(),
  });
}

/** The one list of what the device keeps for a player: a new owner of such data is a line here. */
function playerOwners(p: Parts): PlayerData[] {
  return [
    queueOwner(p.events),
    queueOwner(p.progress),
    queueOwner(p.bugs),
    queueOwner(p.crashes),
    { delete: (owner) => p.files.drop(owner) },
    { merge: (from, to) => p.announcements.move(from, to), delete: (owner) => p.announcements.drop(owner) },
    p.presence,
    p.licences,
    p.levels,
    p.consent,
    p.reminder,
    p.economy,
  ];
}

/** What the last player's answers left in memory: the next player starts from the app's own values. */
function forgetPlayer(p: Parts): void {
  p.levels.forgetPlayer();
  p.presence.forget();
  p.licences.forget();
  p.experiments.forget();
  p.consent.forget();
  p.crashes.applySettings();
}
