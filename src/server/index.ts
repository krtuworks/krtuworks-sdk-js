/**
 * Server-side helpers, for a game's own server (Node). This entry is not part of the browser or player package: it is
 * reached only as `@krtuworks/sdk/server`, which no browser bundle can resolve, and it needs the app's server credential.
 */
export { BotDrawError, ServerBots, createServerBots, type BotDrawInput, type BotDrawResult, type PoolBot, type ServerBotsOptions } from './bots.js';
export { ServerPlayers, createServerPlayers, type LicenceAnswer, type LicenceInput, type PlayerFacts, type PlayerStanding, type PlayerStandingEntry, type ServerPlayersOptions } from './players.js';
export type { ServerCredential } from './serverApi.js';
export { verifyPlayerToken, type VerifiedPlayer, type VerifyPlayerTokenOptions } from './verifyPlayerToken.js';
