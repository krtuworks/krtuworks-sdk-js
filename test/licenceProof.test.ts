import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isKrtuworksError } from '../src/errors.js';
import { licenceProof } from '../src/studioServer/licenceProof.js';
import { platformNames, platformOf, registerPlatform } from '../src/platforms.js';

const ticketOf = (seen: string[], value: string | Uint8Array = 'ab01cd') => async (identity: string) => {
  seen.push(identity);
  return value;
};

test('a platform whose row names a licence proof gives it, made for the identity the row names (control: a platform without one is refused)', async () => {
  const seen: string[] = [];
  assert.deepEqual(await licenceProof('STEAM', ticketOf(seen)), { platform: 'STEAM', proof: { steamTicket: 'ab01cd' } });
  assert.deepEqual(seen, ['krtuworks-licence']);
  await assert.rejects(licenceProof('WEB', ticketOf(seen)), (e: unknown) => isKrtuworksError(e, 'licence_proof_unavailable'));
  assert.equal(seen.length, 1, 'the ticket service was not asked for a platform without a licence ticket');
});

test('a platform invented here with a licence ticket works with no change to the SDK, and its proof is its own (control: the same service for a platform without a row for it is refused)', async () => {
  const seen: string[] = [];
  const take = registerPlatform({ name: 'ATARI', kind: 'console', signIn: 'device-code', ticket: true, licences: true, licenceProof: { identity: 'krtuworks-licence', field: 'atariTicket' } });
  try {
    assert.deepEqual(await licenceProof('ATARI', ticketOf(seen, new Uint8Array([1, 2, 255]))), { platform: 'ATARI', proof: { atariTicket: '0102ff' } });
  } finally {
    take();
  }
  await assert.rejects(licenceProof('ATARI', ticketOf(seen)), (e: unknown) => isKrtuworksError(e, 'licence_proof_unavailable'), 'an unregistered name is nobody\'s proof');
  assert.equal(seen.length, 1);
});

test('no ticket service, or a ticket that is not hex, gives no proof (control: hex does)', async () => {
  await assert.rejects(licenceProof('STEAM', undefined), (e: unknown) => isKrtuworksError(e, 'licence_proof_unavailable'));
  for (const bad of ['', 'xyz', 'abc', new Uint8Array()]) {
    await assert.rejects(licenceProof('STEAM', async () => bad), (e: unknown) => isKrtuworksError(e, 'invalid_response'), String(bad));
  }
  assert.equal((await licenceProof('STEAM', async () => 'AB')).proof.steamTicket, 'AB');
});

test('every registered platform that reads licences with a ticket names how its licence proof is made, and none names it without a ticket (control: the table has such a platform)', () => {
  const withTicket = platformNames().filter((n) => platformOf(n)!.ticket && platformOf(n)!.licences);
  assert.ok(withTicket.length > 0);
  for (const name of withTicket) assert.ok(platformOf(name)!.licenceProof, `${name} reads licences with a ticket but names no licence proof`);
  for (const name of platformNames()) if (platformOf(name)!.licenceProof) assert.ok(platformOf(name)!.ticket, `${name} names a licence proof without a ticket`);
});
