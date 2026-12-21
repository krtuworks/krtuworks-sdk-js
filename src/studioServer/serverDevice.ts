import { createDeviceKey, signText, type DeviceKey, type PublicDeviceKey } from '../deviceKey.js';
import { KrtuworksError } from '../errors.js';
import { withLock } from '../locks.js';
import type { KrtuStore } from '../store.js';

/** What a challenge may hold: the studio server's own text, short and safe to put in a signing input. */
const CHALLENGE = /^[A-Za-z0-9._~-]{1,200}$/;
const PREFIX = 'krtuworks-device-proof:';

export interface DeviceProof {
  challenge: string;
  publicKey: PublicDeviceKey;
  /** ES256 over `krtuworks-device-proof:<challenge>`, raw r||s, base64url. */
  signature: string;
}

/**
 * The device's key for the studio's server: made when first asked for, kept under its own name and never tied to an account or
 * a guest, so it outlives sign-outs, merges and deleted accounts. It is never sent to Krtuworks.
 */
export class ServerDevice {
  private readonly name: string;
  private loading: Promise<DeviceKey> | null = null;

  constructor(
    clientId: string,
    private readonly store: KrtuStore,
  ) {
    this.name = `krtu:${clientId}:server-device-key`;
  }

  private key(): Promise<DeviceKey> {
    this.loading ??= withLock(this.name, async () => {
      const kept = await this.store.get<DeviceKey>(this.name);
      if (kept) return kept;
      const made = await createDeviceKey();
      await this.store.set(this.name, made);
      return made;
    }).catch((err: unknown) => {
      this.loading = null;
      throw err;
    });
    return this.loading;
  }

  /** The key's RFC 7638 thumbprint: the id the studio's server knows this device by. */
  async id(): Promise<string> {
    return (await this.key()).thumbprint;
  }

  /** Signs a challenge the studio's server made; anything it could not have made is refused before the key is touched. */
  async proof(challenge: string): Promise<DeviceProof> {
    if (typeof challenge !== 'string' || !CHALLENGE.test(challenge)) {
      throw new KrtuworksError('invalid_request', 'The challenge is 1 to 200 characters of letters, digits and . _ ~ -.');
    }
    const key = await this.key();
    return { challenge, publicKey: key.publicJwk, signature: await signText(key, PREFIX + challenge) };
  }
}
