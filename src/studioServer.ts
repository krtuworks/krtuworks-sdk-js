import type { Clock } from './clock.js';
import type { ResolvedOptions } from './config.js';
import type { Identity } from './identity.js';
import { callOwner } from './ownerCall.js';
import type { KrtuStore } from './store.js';
import type { Answer } from './transport.js';
import { StudioCalls, type StudioCall } from './studioServer/calls.js';
import { licenceProof, type LicenceProof } from './studioServer/licenceProof.js';
import { NarrowTokens } from './studioServer/narrowTokens.js';
import { ServerDevice, type DeviceProof } from './studioServer/serverDevice.js';

export type { DeviceProof } from './studioServer/serverDevice.js';
export type { LicenceProof } from './studioServer/licenceProof.js';
export type { StudioCall } from './studioServer/calls.js';

export interface StudioServerDeps {
  opts: ResolvedOptions;
  identity: Identity;
  store: KrtuStore;
  fetchFn: typeof fetch;
  clock: Clock;
  licenceTicket?: (identity: string) => Promise<string | Uint8Array>;
}

/** What the game hands its own server (the studio's), to prove who plays and on which device. Krtuworks never sees the device key. */
export class StudioServer {
  private readonly tokens: NarrowTokens;
  private readonly calls: StudioCalls;
  private readonly device: ServerDevice;

  constructor(private readonly d: StudioServerDeps) {
    this.tokens = new NarrowTokens(d.opts, d.identity, d.fetchFn, d.clock);
    this.calls = new StudioCalls(d.identity, this.tokens, d.fetchFn);
    this.device = new ServerDevice(d.opts.clientId, d.store);
  }

  /** The narrow token of the player now (Bearer for the studio's server); kept until shortly before it ends. */
  async token(): Promise<string> {
    return this.tokens.forOwner(callOwner(this.d.identity));
  }

  /** A call to the studio's server with the narrow token of `call.owner` (default: the player now). */
  request(url: string, call: StudioCall = {}): Promise<Answer> {
    return this.calls.request(url, call);
  }

  /** Signs a challenge the studio's server made with this device's server key. */
  deviceProof(challenge: string): Promise<DeviceProof> {
    return this.device.proof(challenge);
  }

  /** The id of this device's server key (its RFC 7638 thumbprint). */
  deviceId(): Promise<string> {
    return this.device.id();
  }

  /** A fresh licence proof of the running platform, for the studio's server to pass to Krtuworks. Throws `licence_proof_unavailable` where there is none. */
  licenceProof(): Promise<LicenceProof> {
    return licenceProof(this.d.opts.platform, this.d.licenceTicket);
  }
}
