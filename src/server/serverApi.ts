import { Clock } from '../clock.js';
import { DEV_ORIGIN, DEV_RESOURCE, ID_ORIGIN } from '../config.js';
import { errorOf, form, send, type Answer } from '../transport.js';

/** The app's server credential: a client id and its secret, from the owner or the partner console. */
export interface ServerCredential {
  clientId: string;
  clientSecret: string;
}

export interface ServerApiOptions {
  /** Defaults to `KRTU_SERVER_CLIENT_ID` and `KRTU_SERVER_CLIENT_SECRET` from the environment; an explicit value wins. */
  credential?: ServerCredential;
  /** For tests and proxies; the Krtuworks servers by default. */
  fetch?: typeof fetch;
  idOrigin?: string;
  devOrigin?: string;
}

/** The app's calls to the Krtuworks server (`/v1`), with the server token of its credential. */
export class ServerApi {
  private readonly clock = new Clock();
  private token: { value: string; until: number } | null = null;
  private readonly credential: ServerCredential;
  private readonly fetchFn: typeof fetch;

  /** `who` names the helper in the error of a missing credential. */
  constructor(
    private readonly options: ServerApiOptions,
    who: string,
  ) {
    const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
    const clientId = options.credential?.clientId ?? env.KRTU_SERVER_CLIENT_ID;
    const clientSecret = options.credential?.clientSecret ?? env.KRTU_SERVER_CLIENT_SECRET;
    if (!clientId || !clientSecret) throw new TypeError(`${who}: no server credential (pass \`credential\` or set KRTU_SERVER_CLIENT_ID and KRTU_SERVER_CLIENT_SECRET).`);
    this.credential = { clientId, clientSecret };
    this.fetchFn = options.fetch ?? fetch;
  }

  /** The answer of a call, whatever its status; a 401 is asked once more with a new server token. */
  async call(method: string, path: string, body?: string): Promise<Answer> {
    const answer = await this.once(method, path, body, false);
    return answer.status === 401 ? this.once(method, path, body, true) : answer;
  }

  private async once(method: string, path: string, body: string | undefined, fresh: boolean): Promise<Answer> {
    const headers: Record<string, string> = { authorization: `Bearer ${await this.accessToken(fresh)}` };
    if (body !== undefined) headers['content-type'] = 'application/json';
    return send(this.fetchFn, this.clock, `${this.options.devOrigin ?? DEV_ORIGIN}${path}`, { method, headers, body });
  }

  /** The server token (ten minutes), asked for again a minute before it ends or when the server refused it. */
  private async accessToken(fresh: boolean): Promise<string> {
    if (!fresh && this.token && this.token.until > Date.now() + 60_000) return this.token.value;
    const basic = btoa(`${encodeURIComponent(this.credential.clientId)}:${encodeURIComponent(this.credential.clientSecret)}`);
    const { body, headers } = form({ grant_type: 'client_credentials', resource: DEV_RESOURCE, scope: 'app:server' });
    const answer = await send(this.fetchFn, this.clock, `${this.options.idOrigin ?? ID_ORIGIN}/oidc/token`, {
      method: 'POST',
      headers: { ...headers, authorization: `Basic ${basic}` },
      body,
    });
    const value = answer.json?.access_token;
    if (answer.status !== 200 || typeof value !== 'string') throw errorOf(answer);
    const seconds = typeof answer.json?.expires_in === 'number' ? answer.json.expires_in : 600;
    this.token = { value, until: Date.now() + seconds * 1000 };
    return value;
  }
}

const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** Throws when `slug` cannot be an app's slug (it becomes a path). */
export function assertSlug(slug: string, who: string): void {
  if (typeof slug !== 'string' || !SLUG.test(slug)) throw new TypeError(`${who}: the app slug is not valid.`);
}

/** Throws the server's error for an answer that is not a success. */
export function succeeded(answer: Answer): Record<string, unknown> {
  if (answer.status < 200 || answer.status >= 300) throw errorOf(answer);
  return answer.json ?? {};
}
