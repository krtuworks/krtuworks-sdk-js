import { KrtuworksError } from '../errors.js';
import { platformOf } from '../platforms.js';

export interface LicenceProof {
  /** The platform's name, as the studio's server passes it on. */
  platform: string;
  /** What the platform's row names: Steam `{ steamTicket }`. */
  proof: Record<string, string>;
}

const HEX = /^(?:[0-9a-f]{2})+$/i;

const unavailable = (why: string): KrtuworksError => new KrtuworksError('licence_proof_unavailable', why);

function hexOf(ticket: string | Uint8Array): string {
  const hex = typeof ticket === 'string' ? ticket : Array.from(ticket, (b) => b.toString(16).padStart(2, '0')).join('');
  if (!HEX.test(hex)) throw new KrtuworksError('invalid_response', 'The platform gave no licence ticket.');
  return hex;
}

/**
 * A fresh licence proof of the running platform for the studio's server. The platform's row says whether it has one and how it is
 * shaped; a platform without a row for it never borrows another platform's proof.
 */
export async function licenceProof(platformName: string, ticket: ((identity: string) => Promise<string | Uint8Array>) | undefined): Promise<LicenceProof> {
  const platform = platformOf(platformName);
  if (!platform?.licenceProof) throw unavailable(`The platform ${platformName} has no licence ticket.`);
  if (!ticket) throw unavailable('This build gave the SDK no licence ticket service (the licenceTicket option).');
  const { identity, field } = platform.licenceProof;
  return { platform: platform.name, proof: { [field]: hexOf(await ticket(identity)) } };
}
