import { KrtuworksError } from '../errors.js';

/** An unknown key id makes a new read of the key set only this long after the last one, so a forged id cannot make a server fetch on every request. */
const REFETCH_MS = 30_000;

interface Jwk {
  kty?: string;
  crv?: string;
  x?: string;
  y?: string;
  kid?: string;
}

/** The ES256 keys of one JWKS address: read when first needed, again for an unknown key id (at most every 30 s), one read at a time. */
export class Jwks {
  private keys = new Map<string, CryptoKey>();
  private readAt = 0;
  private reading: Promise<void> | null = null;

  constructor(private readonly url: string) {}

  /** The verification key for `kid`, or undefined when the set has none (also after the permitted new read). */
  async key(kid: string, fetchFn: typeof fetch): Promise<CryptoKey | undefined> {
    const kept = this.keys.get(kid);
    if (kept) return kept;
    if (this.readAt !== 0 && Date.now() - this.readAt < REFETCH_MS) return undefined;
    this.reading ??= this.read(fetchFn).finally(() => {
      this.reading = null;
    });
    await this.reading;
    return this.keys.get(kid);
  }

  private async read(fetchFn: typeof fetch): Promise<void> {
    this.readAt = Date.now();
    let json: { keys?: Jwk[] };
    try {
      const res = await fetchFn(this.url);
      if (!res.ok) throw new Error(`status ${res.status}`);
      json = (await res.json()) as { keys?: Jwk[] };
    } catch (err) {
      throw new KrtuworksError('jwks_unavailable', `The key set could not be read: ${(err as Error).message}`);
    }
    const next = new Map<string, CryptoKey>();
    for (const jwk of Array.isArray(json.keys) ? json.keys : []) {
      if (jwk.kty !== 'EC' || jwk.crv !== 'P-256' || typeof jwk.kid !== 'string' || typeof jwk.x !== 'string' || typeof jwk.y !== 'string') continue;
      const key = await crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
      next.set(jwk.kid, key);
    }
    this.keys = next;
  }
}

const sets = new Map<string, Jwks>();

/** The one key set of an address: shared by every check in this process, so the throttle holds across them. */
export function jwksOf(url: string): Jwks {
  let set = sets.get(url);
  if (!set) {
    set = new Jwks(url);
    sets.set(url, set);
  }
  return set;
}
