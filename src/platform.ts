import type { Api } from './api.js';
import { KrtuworksError } from './errors.js';

type Raw = Record<string, unknown>;

/** A platform whose accounts the server can mirror with (any platform name; the ones shipped are Steam, iOS and Android). */
export type LinkPlatform = 'STEAM' | 'IOS' | 'ANDROID' | (string & {});

/** How the rules treated a platform account: mirrored (ACTIVE), waiting for the player's answer, refused, over the limit of two, or held by another account. */
export type PlatformLinkState = 'ACTIVE' | 'PENDING_CONSENT' | 'REFUSED' | 'LIMIT' | 'MISMATCH';

/** One platform account of the player in this app. */
export interface PlatformLink {
  platform: LinkPlatform | string;
  platformAccountId: string;
  /** A state this SDK does not know is passed on as it came. */
  state: PlatformLinkState | string;
  /** The player's own answer for that platform account; null when none was given. */
  consent: 'ALLOWED' | 'REFUSED' | null;
  firstVerifiedAt: string | null;
  lastVerifiedAt: string | null;
}

export type AdMode = 'OFF' | 'NON_PERSONALIZED' | 'STANDARD';

/** A mode this SDK does not know (or none) is `OFF`: an unknown answer never shows an ad. */
function adModeOf(v: unknown): AdMode {
  return v === 'STANDARD' || v === 'NON_PERSONALIZED' ? v : 'OFF';
}

/** What a rewarded placement gives: an amount of a currency, or a count of an item. */
export interface AdReward {
  currency: string | null;
  amount: number;
  item: string | null;
  qty: number;
}

/** One placement of the app as this session may be shown it. */
export interface AdPlacementStatus {
  placement: string;
  /** `FULLSCREEN` (shown at a moment the game reports), `REWARDED` (shown when the player asks), `APP_OPEN` (shown when the app opens) or `BANNER` (a strip of the screen). A value this SDK does not know is passed on as it came. */
  type: 'FULLSCREEN' | 'REWARDED' | 'APP_OPEN' | 'BANNER' | string;
  /** The ad network that shows the placement (`ADMOB`); a build without a handler for it treats the placement as no fill. */
  network: string;
  /** The ad unit of this session's platform; null when the placement has none. */
  unit: string | null;
  /** An `APP_OPEN` placement: the least hours between two of its ads; null for the other formats. */
  intervalHours: number | null;
  /** True when the capabilities this SDK reported do not include the placement's network and format (a browser reports none). */
  unsupported: boolean;
  /** The same decision a moment or a ticket asks: false means an ad asked for now is refused. */
  available: boolean;
  /** Rewarded placements: `FIXED` (the player asks, the reward is fixed) or `BOOST` (the app's server announces a reward the player may increase). */
  rewardKind: 'FIXED' | 'BOOST' | string | null;
  /** A `FIXED` placement's reward; null otherwise. */
  reward: AdReward | null;
  /** A limited `FIXED` placement: the rewards left today; null when it has no daily limit. */
  remainingToday: number | null;
}

/** A boost the app's server announced and the player has not started yet. */
export interface AdOffer {
  ticketId: string;
  /** The server's operation id the boost belongs to (for a match boost `match:<id>:seat:<n>`); empty when the server sent none. */
  ref: string;
  placement: string;
  kind: 'BOOST' | 'FIXED' | string;
  /** The extra reward the ad gives. */
  reward: AdReward;
  /** The ad must be started before this time (ISO). */
  startBy: string;
}

/** Where a rewarded ticket stands; a value this SDK does not know is passed on as it came. */
export type AdTicketState = 'CLAIMED' | 'PAID' | 'FORFEIT' | 'ISSUED' | string;

/** `GET /v1/me/ads/rewarded/{ticketId}`: one ticket of the player, so a game learns from the ticket itself whether its reward was paid. */
export interface AdTicket {
  ticketId: string;
  placement: string;
  kind: 'BOOST' | 'FIXED' | string;
  state: AdTicketState;
  /** What the ticket pays. */
  reward: AdReward;
  /** The server's operation id of the ticket; null when the server sent none. */
  ref: string | null;
  /** The ad must be started before this time (ISO). */
  startBy: string;
  /** When the reward was paid (ISO); null until it is. */
  paidAt: string | null;
}

/** `GET /v1/me/ads`: whether this player sees ads, what exempts them, the placements and the boost offers. */
export interface AdsStatus {
  enabled: boolean;
  platformEligible: boolean;
  /** `OFF`: no ad is shown to this player; `NON_PERSONALIZED`: only ads that are not personalized; `STANDARD`: any ad. */
  adMode: AdMode;
  exempt: { adFree: boolean; seasonPass: boolean };
  placements: AdPlacementStatus[];
  offers: AdOffer[];
  serverTime: string;
}

const text = (v: unknown): string => (typeof v === 'string' ? v : '');
const textOrNull = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const whole = (v: unknown): number => (typeof v === 'number' ? v : 0);

function rewardOf(v: unknown): AdReward {
  const raw = (v && typeof v === 'object' ? v : {}) as Raw;
  return { currency: textOrNull(raw.currency), amount: whole(raw.amount), item: textOrNull(raw.item), qty: whole(raw.qty) };
}

function placementOf(raw: Raw): AdPlacementStatus {
  return {
    placement: text(raw.placement),
    type: text(raw.type),
    network: text(raw.network),
    unit: textOrNull(raw.unit),
    intervalHours: typeof raw.intervalHours === 'number' ? raw.intervalHours : null,
    unsupported: raw.unsupported === true,
    available: raw.available === true,
    rewardKind: textOrNull(raw.rewardKind),
    reward: raw.reward && typeof raw.reward === 'object' ? rewardOf(raw.reward) : null,
    remainingToday: typeof raw.remainingToday === 'number' ? raw.remainingToday : null,
  };
}

function offerOf(raw: Raw): AdOffer {
  return { ticketId: text(raw.ticketId), ref: text(raw.ref), placement: text(raw.placement), kind: text(raw.kind), reward: rewardOf(raw.reward), startBy: text(raw.startBy) };
}

function ticketOf(raw: Raw): AdTicket {
  return {
    ticketId: text(raw.ticketId),
    placement: text(raw.placement),
    kind: text(raw.kind),
    state: text(raw.state),
    reward: rewardOf(raw.reward),
    ref: textOrNull(raw.ref),
    startBy: text(raw.startBy),
    paidAt: textOrNull(raw.paidAt),
  };
}

const objects = (v: unknown): Raw[] => (Array.isArray(v) ? (v.filter((o) => o && typeof o === 'object') as Raw[]) : []);

function linkOf(raw: Raw): PlatformLink {
  return {
    platform: text(raw.platform),
    platformAccountId: text(raw.platformAccountId),
    state: text(raw.state),
    consent: raw.consent === 'ALLOWED' || raw.consent === 'REFUSED' ? raw.consent : null,
    firstVerifiedAt: textOrNull(raw.firstVerifiedAt),
    lastVerifiedAt: textOrNull(raw.lastVerifiedAt),
  };
}

/** Gives the id of the open session (opening one when none is) or null when no session can be had. */
export type SessionId = () => Promise<string | null>;

async function required(session: SessionId): Promise<string> {
  const id = await session();
  if (!id) throw new KrtuworksError('session_not_open', 'This call needs an open session; turn the sessions module on.', 422);
  return id;
}

/**
 * The platform accounts the player mirrors with in this app (read) and the player's answer about them. A web
 * session shows no platform account, so a consent or removal for one the session did not show is refused
 * `platform_account_not_verified`.
 */
export class PlatformLinks {
  constructor(
    private readonly api: Api,
    private readonly session: SessionId,
  ) {}

  /** `GET /v1/me/platform-links`. */
  async list(): Promise<PlatformLink[]> {
    const answer = await this.api.player('/v1/me/platform-links');
    const links = (answer.json ?? {}).links;
    return Array.isArray(links) ? (links as Raw[]).map(linkOf) : [];
  }

  /** The player's answer for a platform account waiting for it (`allow` true or false); the link as it stands after the answer. */
  async consent(platform: LinkPlatform, platformAccountId: string, allow: boolean): Promise<PlatformLink> {
    const sessionId = await required(this.session);
    const answer = await this.api.player('/v1/me/platform-links/consent', { method: 'POST', json: { platform, platformAccountId, allow, sessionId } });
    return linkOf((((answer.json ?? {}) as Raw).platformLink ?? {}) as Raw);
  }

  /** Removes the player's platform account from every app of the player (the same removal the account site makes); true when it was removed. */
  async remove(platform: LinkPlatform, platformAccountId: string): Promise<boolean> {
    const sessionId = await required(this.session);
    const answer = await this.api.player('/v1/me/platform-links/remove', { method: 'POST', json: { platform, platformAccountId, sessionId } });
    return ((answer.json ?? {}) as Raw).removed === true;
  }
}

/** What an SDK build can show: one entry per ad network with the formats its handler serves. */
export interface AdCapability {
  network: string;
  formats: string[];
}

/** `Ads.capabilities()`: what this build can show. A browser has no ad network: the list is empty and it shows nothing. */
export interface AdCapabilities {
  platform: 'web';
  networks: AdCapability[];
}

/**
 * Ads are shown by a mobile app's own ad plugin; a plain browser has no ad network, so it can only read what this player
 * would be shown. The calls that show an ad are here so a game that targets the web and phones shares one code path: in a
 * browser they throw `platform_not_supported` and send nothing.
 */
export class Ads {
  constructor(
    private readonly api: Api,
    private readonly session: SessionId,
    private readonly moduleOn: () => boolean,
  ) {}

  /** `GET /v1/me/ads` for the open session. Throws `module_disabled` (nothing is sent) when the owner turned ads off. */
  async status(): Promise<AdsStatus> {
    if (!this.moduleOn()) throw new KrtuworksError('module_disabled', 'Ads are off in this app.', 403);
    const sessionId = await required(this.session);
    // the capability report: a browser can show no ad, so every placement answers `unsupported` and not available
    const answer = await this.api.player('/v1/me/ads', { query: { sessionId, capabilities: '' } });
    const raw = (answer.json ?? {}) as Raw;
    const exempt = (raw.exempt && typeof raw.exempt === 'object' ? raw.exempt : {}) as Raw;
    return {
      enabled: raw.enabled === true,
      platformEligible: raw.platformEligible === true,
      adMode: adModeOf(raw.adMode),
      exempt: { adFree: exempt.adFree === true, seasonPass: exempt.seasonPass === true },
      placements: objects(raw.placements).map(placementOf),
      offers: objects(raw.offers).map(offerOf),
      serverTime: text(raw.serverTime),
    };
  }

  /** What this build can show: nothing in a browser. A native SDK lists its ad networks and their formats; a placement outside the list is treated as no fill. */
  capabilities(): AdCapabilities {
    return { platform: 'web', networks: [] };
  }

  /** `GET /v1/me/ads/rewarded/{ticketId}` for the open session: the state of one of the player's tickets. Throws `ticket_not_found` when the player has none; `module_disabled` (nothing is sent) when the owner turned ads off. */
  async ticket(ticketId: string): Promise<AdTicket> {
    if (!this.moduleOn()) throw new KrtuworksError('module_disabled', 'Ads are off in this app.', 403);
    const sessionId = await required(this.session);
    const answer = await this.api.player(`/v1/me/ads/rewarded/${encodeURIComponent(ticketId)}`, { query: { sessionId } });
    const raw = (answer.json ?? {}) as Raw;
    return ticketOf((raw.ticket && typeof raw.ticket === 'object' ? raw.ticket : {}) as Raw);
  }

  /** Reports a moment of the game to a full-screen placement and shows the ad when one is due. Always throws `platform_not_supported` in a browser. */
  async moment(_placement: string, _momentId: string): Promise<never> {
    return unsupported();
  }

  /** Shows the ad of an app-open placement (a cold start or a return to the foreground). Always throws `platform_not_supported` in a browser. */
  async appOpen(_placement: string): Promise<never> {
    return unsupported();
  }

  /** Shows the banner of a placement. Always throws `platform_not_supported` in a browser. */
  async showBanner(_placement: string, _position?: 'top' | 'bottom'): Promise<never> {
    return unsupported();
  }

  /** Asks for a fixed reward of a rewarded placement and shows its ad. Always throws `platform_not_supported` in a browser. */
  async showRewarded(_placement: string): Promise<never> {
    return unsupported();
  }

  /** Starts the ad of a boost the app's server announced. Always throws `platform_not_supported` in a browser. */
  async showBoost(_ticketId: string): Promise<never> {
    return unsupported();
  }
}

function unsupported(): never {
  throw new KrtuworksError('platform_not_supported', 'A browser has no ad network; ads are shown by the mobile app.', 422);
}

/**
 * Lines achievements up with a platform's: what to unlock here, what to unlock there and what support took back here
 * that the platform still has. The open session (when there is one) goes with it: the server mirrors only with the
 * platform account the session proved.
 */
export async function syncAchievements(
  api: Api,
  opts: { platform: string; build: string },
  session: { id: string } | null,
  unlocked: string[],
): Promise<{ unlockedHere: string[]; toPlatform: string[]; toClear: string[] }> {
  const answer = await api.player('/v1/me/progress/platform-sync', {
    method: 'POST',
    json: { platform: opts.platform, build: opts.build, unlocked, ...(session ? { sessionId: session.id } : {}) },
  });
  return {
    unlockedHere: (answer.json?.unlockedHere as string[]) ?? [],
    toPlatform: (answer.json?.toPlatform as string[]) ?? [],
    toClear: (answer.json?.toClear as string[]) ?? [],
  };
}
