import { ID_ORIGIN } from '../config.js';
import { KrtuworksError } from '../errors.js';
import { fromBase64Url } from '../ids.js';
import { jwksOf } from './jwks.js';

const TYPE = 'krtu-server+jwt';
const SKEW_SECONDS = 5;

export interface VerifyPlayerTokenOptions {
  /** The studio server's audience: the address the studio declared for this app and environment. */
  audience: string;
  /** The app's slug. */
  slug: string;
  environment: 'TEST' | 'LIVE';
  /** Defaults to Krtuworks ID's issuer. */
  issuer?: string;
  /** Defaults to the JWKS of Krtuworks ID. */
  jwksUrl?: string;
  /** For tests and proxies. */
  fetch?: typeof fetch;
}

export interface VerifiedPlayer {
  /** The id the app knows the player by (the same as the player token's). */
  subject: string;
  /** The sign-in the token came from: `players.standing` tells whether it still stands. */
  grantId: string;
  /** Null for a guest. */
  username: string | null;
  picture: string | null;
}

const refuse = (reason: string, message: string): KrtuworksError =>
  new KrtuworksError('invalid_player_token', message, 0, null, { reason });

function parse(token: string, index: 0 | 1): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(fromBase64Url(token.split('.')[index]!)));
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // Falls through to the refusal below.
  }
  throw refuse('malformed', 'The token is not a signed token.');
}

const textOf = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);

/**
 * Checks a player's narrow token on the studio's server: the ES256 signature against Krtuworks ID's key set, the type, issuer, audience,
 * expiry (5 s of clock skew), app and environment. Throws `invalid_player_token` with `details.reason` for any miss; it never
 * treats an unknown key, type or algorithm as a known one.
 */
export async function verifyPlayerToken(token: string, options: VerifyPlayerTokenOptions): Promise<VerifiedPlayer> {
  if (typeof token !== 'string' || token.split('.').length !== 3) throw refuse('malformed', 'The token is not a signed token.');
  const header = parse(token, 0);
  if (header.typ !== TYPE) throw refuse('wrong_type', 'The token is not a studio server token.');
  if (header.alg !== 'ES256') throw refuse('wrong_algorithm', 'The token is not signed with ES256.');
  const kid = textOf(header.kid);
  if (!kid) throw refuse('malformed', 'The token names no key.');
  const jwks = jwksOf(options.jwksUrl ?? `${ID_ORIGIN}/oidc/jwks`);
  const key = await jwks.key(kid, options.fetch ?? fetch);
  if (!key) throw refuse('unknown_key', 'The token is signed with a key Krtuworks ID does not publish.');
  const [head, body, signature] = token.split('.') as [string, string, string];
  const signed = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, fromBase64Url(signature) as BufferSource, new TextEncoder().encode(`${head}.${body}`));
  if (!signed) throw refuse('bad_signature', 'The token signature is not valid.');
  const claims = parse(token, 1);
  if (claims.iss !== (options.issuer ?? `${ID_ORIGIN}/oidc`)) throw refuse('wrong_issuer', 'The token is from another issuer.');
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!audiences.includes(options.audience)) throw refuse('wrong_audience', 'The token is not for this server.');
  if (typeof claims.exp !== 'number' || claims.exp + SKEW_SECONDS < Date.now() / 1000) throw refuse('expired', 'The token has expired.');
  if (claims.app !== options.slug) throw refuse('wrong_app', 'The token is for another app.');
  if (claims.env !== options.environment) throw refuse('wrong_environment', 'The token is for another environment.');
  const subject = textOf(claims.sub);
  const grantId = textOf(claims.gid);
  if (!subject || !grantId) throw refuse('malformed', 'The token names no player or sign-in.');
  return { subject, grantId, username: textOf(claims.preferred_username), picture: textOf(claims.picture) };
}
