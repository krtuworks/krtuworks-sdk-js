import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Krtuworks } from '../src/client.js';
import { isKrtuworksError } from '../src/errors.js';
import { memoryStore, type KrtuStore } from '../src/store.js';
import { KrtuworksUi, type UiAnswer, type UiHost } from '../src/ui/core.js';
import { FakeServer, options, tokenAnswer, verifyProof } from './fakeServer.js';

const TERMS = { birthDate: '2000-01-01', acceptedTerms: 'TERMS:v1 PRIVACY:v2' };
const PREFIX = 'krtu:buried.test.web:';
const KEY = `${PREFIX}deviceKey`;
const META = `${PREFIX}meta`;
const TOKENS = `${PREFIX}tokens`;
const NOTE = `${PREFIX}erasing`;
const DEVICE_KEY_GRANT = 'urn:krtuworks:params:oauth:grant-type:device-key';

interface Tokens {
  subject: string;
  signIn?: string;
  refreshToken: string | null;
  accessToken: string;
}
interface Key {
  known: boolean;
  subject: string | null;
  thumbprint: string;
}

/**
 * A server where every device key is its own guest (the first key is A, the next B, ...), a guest can be deleted, and a deleted guest is refused
 * on its refresh and on its key; plus one store whose writes can be refused by key while `broken` holds, shared by as many clients as a test starts.
 */
function world() {
  const server = new FakeServer();
  const guests = new Map<string, string>();
  const owners = new Map<string, string>();
  const deleted = new Set<string>();
  const revoked = new Set<string>();
  let nonce = 0;
  let grants = 0;
  server.on('POST', '/oidc/device-key/challenge', () => ({ json: { nonce: `n${(nonce += 1)}`.padEnd(43, 'x'), expires_in: 60 } }));
  server.on('POST', '/oidc/token', (call) => {
    const grant = call.form!.get('grant_type');
    if (grant === DEVICE_KEY_GRANT) {
      grants += 1;
      const { payload } = verifyProof(call.form!.get('assertion')!);
      let subject = guests.get(payload.key_thumbprint);
      if (!subject) {
        if (state.unavailable) return { status: 503, json: { error: 'temporarily_unavailable', error_description: 'try later' } };
        if (state.tooYoung) return { status: 400, json: { error: 'too_young', error_description: 'Too young.' } };
        if (!call.form!.get('birth_date')) return { status: 400, json: { error: 'invalid_birth_date', error_description: 'Enter a valid date of birth.' } };
        subject = `pw_guest_${String.fromCharCode(97 + guests.size).repeat(12)}`;
        guests.set(payload.key_thumbprint, subject);
      }
      if (deleted.has(subject)) return { status: 400, json: { error: 'invalid_grant', error_description: 'account_deleted' } };
      if (revoked.has(subject)) return { status: 400, json: { error: 'invalid_grant', error_description: 'device_key_revoked' } };
      const answer = tokenAnswer(subject);
      owners.set(String(answer.refresh_token), subject);
      return { json: answer };
    }
    if (grant === 'refresh_token') {
      const subject = owners.get(call.form!.get('refresh_token') ?? '');
      if (!subject || deleted.has(subject)) return { status: 400, json: { error: 'invalid_grant', error_description: 'grant request is invalid' } };
      const answer = tokenAnswer(subject);
      owners.set(String(answer.refresh_token), subject);
      return { json: answer };
    }
    return { status: 400, json: { error: 'unsupported_grant_type' } };
  });
  const base = memoryStore();
  const state = {
    refuse: (_op: 'set' | 'delete', _key: string) => false,
    /** A promise a read of the key waits for after it has read the value, or null. */
    hold: (_key: string): Promise<void> | null => null,
    unavailable: false,
    tooYoung: false,
  };
  const store: KrtuStore = {
    get: async (key) => {
      const value = await base.get(key);
      await state.hold(key);
      return value as never;
    },
    keys: (prefix) => base.keys(prefix),
    set: async (key, value) => {
      if (state.refuse('set', key)) throw new Error('refused');
      await base.set(key, value);
    },
    delete: async (key) => {
      if (state.refuse('delete', key)) throw new Error('refused');
      await base.delete(key);
    },
  };
  const start = () => Krtuworks.initialize(options(server, { store }));
  const heardOf = (krtu: Krtuworks) => {
    const heard: Array<{ type: string; reason?: string; subject?: string }> = [];
    krtu.onIdentityChange((c) => heard.push(c as never));
    return heard;
  };
  return { server, base, state, deleted, revoked, start, heardOf, grants: () => grants, guests };
}

const signedOutOf = (heard: Array<{ type: string }>) => heard.filter((c) => c.type === 'signed_out');
const tokensOf = (store: KrtuStore) => store.get<Tokens>(TOKENS);
const keyOf = (store: KrtuStore) => store.get<Key>(KEY);

test('the owed cleanup of a deleted guest leaves the device key, tokens and age answers of a newer guest another client made', async () => {
  const w = world();
  const first = await w.start();
  await first.signInAsGuest(TERMS);
  const a = (await tokensOf(w.base))!.subject;
  const aKey = (await keyOf(w.base))!;
  w.deleted.add(a);
  w.state.refuse = (op, key) => op === 'delete' && key === KEY;
  await assert.rejects(first['p'].identity.accessToken(true), (e: unknown) => isKrtuworksError(e, 'account_deleted'));
  assert.equal((await keyOf(w.base))?.thumbprint, aKey.thumbprint, 'the key delete was refused: the deleted guest key is still there');
  w.state.refuse = () => false;

  const second = await w.start();
  const b = await second.signInAsGuest(TERMS);
  assert.notEqual(b.subject, a);
  const bKey = (await keyOf(w.base))!;
  assert.equal(bKey.subject, b.subject);
  const bTokens = (await tokensOf(w.base))!;

  const heard = w.heardOf(first);
  const again = await first.signInAsGuest();
  assert.equal(again.subject, b.subject, 'the first client takes up the newer guest');
  assert.deepEqual(await keyOf(w.base), bKey, 'the newer guest key stands');
  assert.deepEqual(await tokensOf(w.base), bTokens, 'the newer guest tokens stand');
  assert.equal(signedOutOf(heard).length, 0);
});

test('the owed cleanup of a deleted guest leaves the age answers a newer guest is waiting with (control: the deleted guest key itself goes)', async () => {
  const w = world();
  const first = await w.start();
  await first.signInAsGuest(TERMS);
  const a = (await tokensOf(w.base))!.subject;
  w.deleted.add(a);
  w.state.refuse = (op, key) => op === 'delete' && key === KEY;
  await assert.rejects(first['p'].identity.accessToken(true), (e: unknown) => isKrtuworksError(e, 'account_deleted'));
  w.state.refuse = () => false;
  // Another client keeps the age answers of the next guest.
  const meta = (await w.base.get<Record<string, unknown>>(META)) ?? { epoch: 0, waitingOwners: [] };
  const request = { birthDate: '1999-05-05', acceptedTerms: TERMS.acceptedTerms };
  await w.base.set(META, { ...meta, guestRequest: request });

  const player = await first.signInAsGuest();
  assert.notEqual(player.subject, a, 'the waiting answers made the new guest');
  assert.equal((await keyOf(w.base))?.subject, player.subject);
  assert.equal(w.guests.size, 2);
});

test('a process restart between the two steps leaves the newer guest alone (control: the deleted guest identity is erased)', async () => {
  const w = world();
  const first = await w.start();
  await first.signInAsGuest(TERMS);
  const a = (await tokensOf(w.base))!.subject;
  w.deleted.add(a);
  w.state.refuse = (op, key) => op === 'delete' && key === KEY;
  await assert.rejects(first['p'].identity.accessToken(true), (e: unknown) => isKrtuworksError(e, 'account_deleted'));
  w.state.refuse = () => false;
  const second = await w.start();
  const b = await second.signInAsGuest(TERMS);
  const bKey = (await keyOf(w.base))!;
  const bTokens = (await tokensOf(w.base))!;

  const restarted = await w.start();
  await restarted.ready();
  assert.equal(restarted.player?.subject, b.subject);
  assert.deepEqual(await keyOf(w.base), bKey);
  assert.deepEqual(await tokensOf(w.base), bTokens);

  // Control: with nobody else in between, the restart erases the deleted guest's key.
  const w2 = world();
  const c1 = await w2.start();
  await c1.signInAsGuest(TERMS);
  w2.deleted.add((await tokensOf(w2.base))!.subject);
  w2.state.refuse = (op, key) => op === 'delete' && key === KEY;
  await assert.rejects(c1['p'].identity.accessToken(true), (e: unknown) => isKrtuworksError(e, 'account_deleted'));
  w2.state.refuse = () => false;
  const c2 = await w2.start();
  await c2.ready();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(await keyOf(w2.base), undefined);
  assert.equal(c2.player, null);
});

/** A guest A whose tokens delete the store refuses once A is deleted: the sign-out is held to be written again (the store keeps refusing until the test lets it recover). */
async function pendingDeleteThenNewerGuest() {
  const w = world();
  const first = await w.start();
  await first.signInAsGuest(TERMS);
  const a = (await tokensOf(w.base))!.subject;
  w.deleted.add(a);
  w.state.refuse = (op, key) => op === 'delete' && key === TOKENS;
  await assert.rejects(first['p'].identity.accessToken(true), (e: unknown) => isKrtuworksError(e, 'account_deleted'));
  return { w, first, a };
}

test('a token delete that failed is not replayed over the guest another client signed in meanwhile', async () => {
  const { w, first, a } = await pendingDeleteThenNewerGuest();
  const second = await w.start();
  await second.ready();
  const b = await second.signInAsGuest(TERMS);
  assert.notEqual(b.subject, a);
  const bTokens = (await tokensOf(w.base))!;
  w.state.refuse = () => false;
  const before = w.grants();

  const taken = await first.signInAsGuest();
  assert.equal(taken.subject, b.subject);
  assert.deepEqual(await tokensOf(w.base), bTokens, 'the newer guest tokens stand');
  assert.equal(w.grants(), before, 'no sign-in was needed');
});

test('the newer guest stays while the server cannot be reached (control: a delete that failed on an unchanged store is written)', async () => {
  const { w, first } = await pendingDeleteThenNewerGuest();
  const second = await w.start();
  await second.ready();
  const b = await second.signInAsGuest(TERMS);
  const bTokens = (await tokensOf(w.base))!;
  w.state.refuse = () => false;
  w.server.offline.add('/oidc/token');
  w.server.offline.add('/oidc/device-key/challenge');
  const taken = await first.signInAsGuest();
  assert.equal(taken.subject, b.subject);
  assert.deepEqual(await tokensOf(w.base), bTokens);

  // Control: nobody else wrote; the held delete goes through at the next read.
  const control = await pendingDeleteThenNewerGuest();
  assert.equal((await tokensOf(control.w.base))?.subject, control.a, 'the refused delete left the deleted guest tokens');
  control.w.state.refuse = () => false;
  await control.first.signOut();
  assert.equal(await tokensOf(control.w.base), undefined);
});

test('a sign-out whose delete failed is not replayed over a newer token generation of the same player', async () => {
  const w = world();
  const first = await w.start();
  await first.signInAsGuest(TERMS);
  const player = first.player!;
  w.state.refuse = (op, key) => op === 'delete' && key === TOKENS;
  await first.signOut();
  w.state.refuse = () => false;
  // Another client holds the same player with tokens of its own.
  const stored = (await tokensOf(w.base))!;
  const newer = { ...stored, accessToken: `${stored.accessToken}.newer`, refreshToken: 'rt-newer', signIn: 'another-sign-in' };
  await w.base.set(TOKENS, newer);

  const taken = await first.signInAsGuest();
  assert.equal(taken.subject, player.subject);
  assert.deepEqual(await tokensOf(w.base), newer, 'the newer generation stands');
});

test('a token write that failed is not replayed over the guest another client signed in meanwhile', async () => {
  const w = world();
  const first = await w.start();
  await first.signInAsGuest(TERMS);
  const a = first.player!;
  w.state.refuse = (op, key) => op === 'set' && key === TOKENS;
  await first['p'].identity.accessToken(true);
  w.state.refuse = () => false;
  const heldBack = (await tokensOf(w.base))!;
  assert.equal(heldBack.subject, a.subject);
  const bTokens = { ...heldBack, subject: 'pw_guest_bbbbbbbbbbbb', accessToken: 'b.access', refreshToken: 'rt-b', signIn: 'b-sign-in' };
  await w.base.set(TOKENS, bTokens);

  await first['p'].identity.accessToken().catch(() => undefined);
  await first['p'].identity.storedTokens?.();
  assert.deepEqual(await tokensOf(w.base), bTokens, 'the refresh answer of the earlier player did not overwrite the stored guest');
});

test('an erase-intent write that keeps failing tells the game of one lost session once, and the cleanup is done when the store recovers', async () => {
  const w = world();
  const first = await w.start();
  await first.signInAsGuest(TERMS);
  const a = first.player!.subject;
  const aKey = (await keyOf(w.base))!;
  const heard = w.heardOf(first);
  w.deleted.add(a);
  w.state.refuse = (op, key) => op === 'set' && key === NOTE;
  await assert.rejects(first['p'].identity.accessToken(true), (e: unknown) => isKrtuworksError(e, 'account_deleted'));
  await assert.rejects(first.signInAsGuest(), (e: unknown) => isKrtuworksError(e, 'device_key_refused'));
  await assert.rejects(first.signInAsGuest(), (e: unknown) => isKrtuworksError(e, 'device_key_refused'));
  assert.deepEqual(
    signedOutOf(heard).map((c) => [c.reason, c.subject]),
    [['account_deleted', a]],
    'one event for the one lost session',
  );

  w.state.refuse = () => false;
  await assert.rejects(first.signInAsGuest(), (e: unknown) => isKrtuworksError(e, 'birth_date_required'));
  assert.equal(await tokensOf(w.base), undefined, 'the stored identity of the deleted guest is gone');
  const fresh = await keyOf(w.base);
  assert.notEqual(fresh?.thumbprint, aKey.thumbprint, 'and so is its key');
  assert.equal(fresh?.known, false, 'only a new unknown key stands');
  assert.deepEqual(await w.base.get(NOTE), [a], 'the erasure note stands');
  assert.equal(signedOutOf(heard).length, 1, 'the recovery tells nothing again');

  // A later guest that signs in and is deleted is told on its own, once.
  const b = await first.signInAsGuest(TERMS);
  w.deleted.add(b.subject);
  await assert.rejects(first['p'].identity.accessToken(true), (e: unknown) => isKrtuworksError(e, 'account_deleted'));
  assert.deepEqual(
    signedOutOf(heard).map((c) => c.subject),
    [a, b.subject],
  );
});

/** A deleted guest A whose tokens delete the store refused: the note names A and the tokens of A are still stored. */
async function deletedGuestStillStored() {
  const w = world();
  const first = await w.start();
  await first.signInAsGuest(TERMS);
  const a = first.player!.subject;
  w.deleted.add(a);
  w.state.refuse = (op, key) => op === 'delete' && key === TOKENS;
  await assert.rejects(first['p'].identity.accessToken(true), (e: unknown) => isKrtuworksError(e, 'account_deleted'));
  w.state.refuse = () => false;
  assert.deepEqual(await w.base.get(NOTE), [a]);
  assert.equal((await tokensOf(w.base))?.subject, a);
  return { w, first, a };
}

test('an opening that has read the erasure note does not delete the guest another client signs in before it removes the record', async () => {
  const { w, first, a } = await deletedGuestStillStored();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let reached!: () => void;
  const readNote = new Promise<void>((resolve) => (reached = resolve));
  let held = false;
  w.state.hold = (key) => {
    if (key !== NOTE || held) return null;
    held = true;
    reached();
    return gate;
  };
  const opening = w.start();
  await readNote;
  const signing = first.signInAsGuest(TERMS);
  await new Promise((r) => setTimeout(r, 30));
  release();
  const [second, b] = await Promise.all([opening, signing]);
  w.state.hold = () => null;

  assert.notEqual(b.subject, a);
  const bKey = (await keyOf(w.base))!;
  assert.equal(bKey.subject, b.subject, 'the key pair of the new guest stands');
  assert.equal((await tokensOf(w.base))?.subject, b.subject, 'the tokens of the new guest stand');
  assert.equal(second.player, null, 'the opening judged the deleted guest it read');
  const restarted = await w.start();
  assert.equal(restarted.player?.subject, b.subject, 'and the next launch finds the new guest');
});

test('an opening removes the stored identity of a deleted guest, also when the same account stored a newer session (control), and leaves another account alone', async () => {
  const { w, a } = await deletedGuestStillStored();
  const stored = (await tokensOf(w.base))!;
  await w.base.set(TOKENS, { ...stored, accessToken: `${stored.accessToken}.newer`, refreshToken: 'rt-newer', signIn: 'newer' });
  const opened = await w.start();
  assert.equal(opened.player, null);
  assert.equal(await tokensOf(w.base), undefined, 'the deleted guest session is removed, newer or not');

  const other = await deletedGuestStillStored();
  await other.w.base.set(TOKENS, { ...(await tokensOf(other.w.base))!, subject: 'pw_guest_zzzzzzzzzzzz' });
  const next = await other.w.start();
  assert.equal(next.player?.subject, 'pw_guest_zzzzzzzzzzzz', 'a record of another account is not the deleted one');
  assert.equal((await tokensOf(other.w.base))?.subject, 'pw_guest_zzzzzzzzzzzz');
  assert.notEqual(a, 'pw_guest_zzzzzzzzzzzz');
});

test('an opening whose delete of a deleted guest record is refused plays no one and removes it at the next launch', async () => {
  const { w } = await deletedGuestStillStored();
  w.state.refuse = (op, key) => op === 'delete' && key === TOKENS;
  const opened = await w.start();
  assert.equal(opened.player, null);
  assert.ok(await tokensOf(w.base), 'the refused delete left the record');
  w.state.refuse = () => false;
  const again = await w.start();
  assert.equal(again.player, null);
  assert.equal(await tokensOf(w.base), undefined);
});

/** The guest A of this device is deleted on the server and its client signed out; the key stays on the device. */
async function deletedKeyOnDevice() {
  const w = world();
  const first = await w.start();
  await first.signInAsGuest(TERMS);
  const a = first.player!.subject;
  await first.signOut();
  assert.equal((await keyOf(w.base))?.subject, a);
  w.deleted.add(a);
  return { w, first, a };
}

test('the answers given with a call that finds the key deleted survive a failed second step and are used by the retry without any answers', async () => {
  const { w, first, a } = await deletedKeyOnDevice();
  w.state.unavailable = true;
  await assert.rejects(first.signInAsGuest({ birthDate: '2001-02-03', acceptedTerms: TERMS.acceptedTerms }), (e: unknown) => isKrtuworksError(e, 'temporarily_unavailable'));
  const meta = await w.base.get<{ guestRequest: { birthDate: string; acceptedTerms: string } | null }>(META);
  assert.deepEqual(meta?.guestRequest, { birthDate: '2001-02-03', acceptedTerms: TERMS.acceptedTerms });

  w.state.unavailable = false;
  const b = await first.signInAsGuest();
  assert.notEqual(b.subject, a);
  assert.equal((await keyOf(w.base))?.subject, b.subject);
  assert.equal((await w.base.get<{ guestRequest: unknown }>(META))?.guestRequest, null, 'the answers are spent once the guest is made');
});

test('the age answers of the previous guest are not carried to the next one; a refusal for good and the own restart still clear the kept answers', async () => {
  const none = await deletedKeyOnDevice();
  none.w.state.unavailable = true;
  await assert.rejects(none.first.signInAsGuest(), (e: unknown) => isKrtuworksError(e, 'birth_date_required'));
  assert.equal((await none.w.base.get<{ guestRequest: unknown }>(META))?.guestRequest ?? null, null, 'no answers were given: none are kept');
  none.w.state.unavailable = false;
  await assert.rejects(none.first.signInAsGuest(), (e: unknown) => isKrtuworksError(e, 'birth_date_required'));

  const refused = await deletedKeyOnDevice();
  refused.w.state.tooYoung = true;
  await assert.rejects(refused.first.signInAsGuest({ birthDate: '2020-01-01', acceptedTerms: TERMS.acceptedTerms }));
  assert.equal((await refused.w.base.get<{ guestRequest: unknown }>(META))?.guestRequest ?? null, null, 'a refusal no retry changes ends the request');

  const reset = await deletedKeyOnDevice();
  reset.w.state.unavailable = true;
  await assert.rejects(reset.first.signInAsGuest({ birthDate: '2001-02-03', acceptedTerms: TERMS.acceptedTerms }));
  await reset.first['p'].identity.startNewGuest();
  assert.equal((await reset.w.base.get<{ guestRequest: unknown }>(META))?.guestRequest ?? null, null);
  reset.w.state.unavailable = false;
  await assert.rejects(reset.first.signInAsGuest(), (e: unknown) => isKrtuworksError(e, 'birth_date_required'));
});

test('taking up a guest another client made is a full identity change, from no player and from another player; a client already running as it says nothing', async () => {
  const w = world();
  const first = await w.start();
  await first.signInAsGuest(TERMS);
  const a = first.player!.subject;
  const second = await w.start();
  await second.ready();
  w.deleted.add(a);
  // The second client finds A deleted, signs out and makes the guest B.
  await assert.rejects(second['p'].identity.accessToken(true), (e: unknown) => isKrtuworksError(e, 'account_deleted'));
  const b = await second.signInAsGuest(TERMS);
  assert.notEqual(b.subject, a);

  // From another player: the first client still holds A in memory.
  const heard = w.heardOf(first);
  assert.equal(first.player?.subject, a);
  const taken = await first.signInAsGuest();
  assert.equal(taken.subject, b.subject);
  assert.equal(first.player?.subject, b.subject);
  assert.equal(first['p'].lifecycle['sessionOwner'], b.subject);
  assert.deepEqual(
    heard.map((c) => [c.type, (c as { player?: { subject: string } }).player?.subject]),
    [['guest', b.subject]],
  );

  // Already running as B: nothing more is said.
  await first.signInAsGuest();
  assert.equal(heard.length, 1);

  // From no player: the client has signed out in memory while the store holds the guest another client made.
  const v = world();
  const lone = await v.start();
  await lone.signInAsGuest(TERMS);
  const loneA = lone.player!.subject;
  const maker = await v.start();
  await maker.ready();
  v.deleted.add(loneA);
  await assert.rejects(lone['p'].identity.accessToken(true), (e: unknown) => isKrtuworksError(e, 'account_deleted'));
  assert.equal(lone.player, null);
  const made = await maker.signInAsGuest(TERMS);
  const heardLone = v.heardOf(lone);
  const joined = await lone.signInAsGuest();
  assert.equal(joined.subject, made.subject);
  assert.equal(lone['p'].lifecycle['sessionOwner'], made.subject);
  assert.deepEqual(
    heardLone.map((c) => c.type),
    ['guest'],
  );
});

/** The guest A of this device has its key refused (not deleted) and two clients of the same store both show the refusal for it. */
async function twoClientsOnRefusedKey() {
  const w = world();
  const first = await w.start();
  await first.signInAsGuest(TERMS);
  const a = first.player!.subject;
  await first.signOut();
  w.revoked.add(a);
  const one = await w.start();
  const two = await w.start();
  const refusal = async (krtu: Krtuworks) => {
    try {
      await krtu.signInAsGuest();
    } catch (e) {
      assert.ok(isKrtuworksError(e, 'device_key_refused'));
      return e as { details: { keyThumbprint?: string } };
    }
    throw new Error('the key was not refused');
  };
  const shown = [await refusal(one), await refusal(two)];
  const aKey = (await keyOf(w.base))!;
  assert.equal(shown[0].details.keyThumbprint, aKey.thumbprint, 'the refusal names the key it is about');
  return { w, one, two, shown, a, aKey };
}

test('a new-guest choice made on a screen that stood open while another client moved on changes neither the key nor the session of the newer guest', async () => {
  const { w, one, two, shown, a, aKey } = await twoClientsOnRefusedKey();
  await two.startNewGuest(shown[1].details.keyThumbprint);
  assert.equal(await keyOf(w.base), undefined, 'the real reset drops the refused key');
  const b = await two.signInAsGuest(TERMS);
  assert.notEqual(b.subject, a);
  const bKey = (await keyOf(w.base))!;
  const bTokens = (await tokensOf(w.base))!;
  assert.notEqual(bKey.thumbprint, aKey.thumbprint);
  assert.equal(bKey.subject, b.subject);

  await one.startNewGuest(shown[0].details.keyThumbprint);
  assert.deepEqual(await keyOf(w.base), bKey, 'the stale choice leaves the newer key');
  assert.deepEqual(await tokensOf(w.base), bTokens, 'and its tokens');
  assert.equal((await one.signInAsGuest()).subject, b.subject, 'the client with the stale screen takes up the newer guest');
  assert.deepEqual(await keyOf(w.base), bKey);

  await w.base.delete(TOKENS);
  const restarted = await w.start();
  assert.equal((await restarted.signInAsGuest()).subject, b.subject, 'after a restart the newer guest opens with its key');
});

test('a stale new-guest choice does not drop the age answers another client is waiting with (control: a choice for the key the device holds drops them)', async () => {
  const { w, one, two, shown } = await twoClientsOnRefusedKey();
  await two.startNewGuest(shown[1].details.keyThumbprint);
  w.state.unavailable = true;
  await assert.rejects(two.signInAsGuest(TERMS), (e: unknown) => isKrtuworksError(e, 'temporarily_unavailable'));
  const waiting = (await w.base.get<{ guestRequest: unknown }>(META))?.guestRequest;
  assert.ok(waiting, 'the answers wait for the retry');
  await one.startNewGuest(shown[0].details.keyThumbprint);
  assert.deepEqual((await w.base.get<{ guestRequest: unknown }>(META))?.guestRequest, waiting);

  const current = (await keyOf(w.base))!;
  await one.startNewGuest(current.thumbprint, current.attempts);
  assert.equal(await keyOf(w.base), undefined);
  assert.equal((await w.base.get<{ guestRequest: unknown }>(META))?.guestRequest ?? null, null);
});

test('the ready-made screen of a refused key, answered after another client started a new guest, takes up that guest and leaves its key', async () => {
  const w = world();
  const first = await w.start();
  await first.signInAsGuest(TERMS);
  const a = first.player!.subject;
  await first.signOut();
  w.revoked.add(a);
  const other = await w.start();
  let seen = 0;
  const host: UiHost = {
    show(screen) {
      seen += 1;
      const answer = (async (): Promise<UiAnswer> => {
        if (screen.kind !== 'error') throw new Error(`unexpected ${screen.kind}`);
        await other.startNewGuest();
        await other.signInAsGuest(TERMS);
        return { kind: 'startOver' };
      })();
      return { answer, close: () => undefined };
    },
    remind: () => ({ answer: Promise.resolve('later' as const), close: () => undefined }),
  };
  const ui = new KrtuworksUi(await w.start(), host, { now: () => new Date('2026-06-01T12:00:00Z') });
  const result = await ui.ensurePlayer();
  const bKey = (await keyOf(w.base))!;
  assert.equal(seen, 1);
  assert.equal(result.status, 'signedIn');
  assert.equal(result.status === 'signedIn' && result.player.subject, bKey.subject);
  assert.notEqual(bKey.subject, a);
  assert.equal((await tokensOf(w.base))!.subject, bKey.subject);
});

/** The age answers given with a call that finds the key deleted, with the store or the server failing in each combination. */
for (const [name, refuse] of [
  ['no extra failure', () => false],
  ['the key delete fails', (op: string, key: string) => op === 'delete' && key === KEY],
  ['the deletion marker cannot be saved and the old account answers deleted again', (op: string, key: string) => op === 'set' && key === NOTE],
] as Array<[string, (op: 'set' | 'delete', key: string) => boolean]>) {
  test(`the answers of a new guest survive a failed call (${name}) and the retry without answers makes the guest`, async () => {
    const { w, first, a } = await deletedKeyOnDevice();
    w.state.unavailable = true;
    w.state.refuse = refuse;
    await assert.rejects(first.signInAsGuest({ birthDate: '2001-02-03', acceptedTerms: TERMS.acceptedTerms }));
    const kept = (await w.base.get<{ guestRequest: unknown }>(META))?.guestRequest;
    assert.deepEqual(kept, { birthDate: '2001-02-03', acceptedTerms: TERMS.acceptedTerms }, 'the answers are kept');

    w.state.unavailable = false;
    w.state.refuse = () => false;
    const b = await first.signInAsGuest();
    assert.notEqual(b.subject, a);
    assert.equal((await keyOf(w.base))?.subject, b.subject);
    assert.equal(w.guests.size, 2);
    assert.equal((await w.base.get<{ guestRequest: unknown }>(META))?.guestRequest ?? null, null, 'the answers are spent once the guest is made');

    // Control: with no answers kept and none given, the age screen is asked for.
    const none = await deletedKeyOnDevice();
    none.w.state.refuse = refuse;
    await assert.rejects(none.first.signInAsGuest(), (e: unknown) => isKrtuworksError(e, 'birth_date_required') || isKrtuworksError(e, 'device_key_refused'));
    none.w.state.refuse = () => false;
    await assert.rejects(none.first.signInAsGuest(), (e: unknown) => isKrtuworksError(e, 'birth_date_required'));
  });
}

test('a new-guest choice made without a key is about the key this client was refused for: stale after another client moved on it changes nothing (control: a single client resets)', async () => {
  const { w, one, two, a } = await twoClientsOnRefusedKey();
  await two.startNewGuest();
  assert.equal(await keyOf(w.base), undefined, 'the real reset drops the refused key');
  const b = await two.signInAsGuest(TERMS);
  const bKey = (await keyOf(w.base))!;
  const bTokens = (await tokensOf(w.base))!;

  await one.startNewGuest();
  assert.deepEqual(await keyOf(w.base), bKey);
  assert.deepEqual(await tokensOf(w.base), bTokens);
  assert.equal((await one.signInAsGuest()).subject, b.subject);
  assert.notEqual(b.subject, a);
});
