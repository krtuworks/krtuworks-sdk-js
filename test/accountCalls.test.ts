import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Krtuworks } from '../src/client.js';
import type { IdentityChange } from '../src/identity.js';
import { FakeServer, guestRoutes, options, tokenAnswer, verifyProof } from './fakeServer.js';

const TERMS = 'TERMS:v1 PRIVACY:v2';
const BIRTH = { birthDate: '2000-01-01', acceptedTerms: TERMS };

function routes(server: FakeServer): void {
  guestRoutes(server);
  server.on('GET', '/v1/apps/buried/config', () => ({ json: { appId: 'app_x', environment: 'TEST', platform: 'WEB', version: '1.0', config: {}, switches: [], serverTime: new Date().toISOString() } }));
  server.on('GET', '/v1/me/telemetry-opt-out', () => ({ json: { optedOut: false, updatedAt: null } }));
}

test("the player's card is read and written by field; a field set to null is cleared and the app and build go with the write (control: an empty answer reads as an empty card)", async () => {
  const server = new FakeServer();
  routes(server);
  let stored: Record<string, string | number | boolean> | null = { nickname: 'Mira' };
  server.on('GET', '/v1/me/profile', () => ({ json: stored ? { fields: stored, updatedAt: '2026-12-01T10:00:00.000Z' } : {} }));
  server.on('PUT', '/v1/me/profile', (call) => {
    stored = { ...stored, ...call.json.fields };
    for (const [k, v] of Object.entries(call.json.fields)) if (v === null) delete stored[k];
    return { json: { fields: stored, updatedAt: '2026-12-02T10:00:00.000Z' } };
  });
  const krtu = await Krtuworks.initialize(options(server));
  try {
    await krtu.signInAsGuest(BIRTH);
    assert.deepEqual(await krtu.getProfile(), { fields: { nickname: 'Mira' }, updatedAt: '2026-12-01T10:00:00.000Z' });
    const written = await krtu.updateProfile({ level: 4, nickname: null });
    assert.deepEqual(written, { fields: { level: 4 }, updatedAt: '2026-12-02T10:00:00.000Z' });
    const put = server.calls.find((c) => c.method === 'PUT' && c.path === '/v1/me/profile')!;
    assert.deepEqual([put.json.platform, put.json.build], ['WEB', '1.0.0']);
    stored = null;
    assert.deepEqual(await krtu.getProfile(), { fields: {}, updatedAt: null });
  } finally {
    await krtu.shutdown();
  }
});

test("a guest's own account calls are proved by the device key: deletion, cancelling it and the data copy (control: the copy is only asked for with `request`)", async () => {
  const server = new FakeServer();
  routes(server);
  const proofs: Array<{ path: string; purpose: unknown }> = [];
  const guestRoute = (path: string, answer: Record<string, unknown>) =>
    server.on('POST', path, (call) => {
      proofs.push({ path, purpose: verifyProof(call.form!.get('assertion')!).payload.purpose });
      return { json: { ...answer, form: Object.fromEntries(call.form!) } };
    });
  guestRoute('/v1/guest/deletion', { deletionDate: '2027-03-01' });
  guestRoute('/v1/guest/deletion/cancel', { status: 'ACTIVE' });
  guestRoute('/v1/guest/data-export', { status: 'READY' });
  const krtu = await Krtuworks.initialize(options(server));
  try {
    await krtu.signInAsGuest(BIRTH);
    assert.deepEqual(await krtu.requestGuestDeletion(), { deletionDate: '2027-03-01' });
    assert.deepEqual(await krtu.cancelGuestDeletion(), { status: 'ACTIVE' });
    const asked = await krtu.guestDataExport({ request: true });
    assert.equal((asked.form as Record<string, string>).request, 'true');
    const plain = await krtu.guestDataExport();
    assert.equal((plain.form as Record<string, string>).request, undefined);
    assert.deepEqual(proofs.map((p) => p.purpose), ['delete', 'cancel_deletion', 'export_download', 'export_download']);
    assert.equal((server.calls.find((c) => c.path === '/v1/guest/deletion')!.form!).get('confirm'), 'true');
  } finally {
    await krtu.shutdown();
  }
});

test('a refused guest call throws the server\'s answer', async () => {
  const server = new FakeServer();
  routes(server);
  server.on('POST', '/v1/guest/deletion/cancel', () => ({ status: 409, json: { error: { code: 'not_pending', message: 'Nothing to cancel.' } } }));
  const krtu = await Krtuworks.initialize(options(server));
  try {
    await krtu.signInAsGuest(BIRTH);
    await assert.rejects(krtu.cancelGuestDeletion(), (err: { code?: string }) => err.code === 'not_pending');
  } finally {
    await krtu.shutdown();
  }
});

/**
 * A guest whose tokens carry no refresh token and expire at once: every call asks the device-key grant again. The
 * first grant answers; later ones answer `later(n)`.
 */
async function expiringGuest(later: (grants: number) => { status?: number; json: unknown } | null) {
  const server = new FakeServer();
  routes(server);
  let grants = 0;
  const changes: IdentityChange[] = [];
  server.on('POST', '/oidc/token', () => {
    grants += 1;
    const other = later(grants);
    if (other) return other;
    return { json: { ...tokenAnswer('pw_guest_aaaaaaaaaaaa', {}, 1), refresh_token: undefined } };
  });
  server.on('GET', '/v1/me/status', () => ({ json: { ok: true } }));
  const krtu = await Krtuworks.initialize(options(server));
  krtu.onIdentityChange((change) => changes.push(change));
  return { server, krtu, changes, grants: () => grants };
}

test('a guest with no refresh token signs in again with its key; it is the same sign-in (control: the grant went twice)', async () => {
  const rig = await expiringGuest(() => null);
  try {
    // The fake guest route is replaced by the one above: the key is new, so the first grant is the age screen's.
    await rig.krtu.signInAsGuest(BIRTH);
    const before = rig.krtu.player;
    await rig.krtu.getStatus();
    assert.equal(rig.grants(), 2);
    assert.equal(rig.krtu.player?.subject, before?.subject);
  } finally {
    await rig.krtu.shutdown();
  }
});

const refusal = (description: string) => ({ status: 400, json: { error: 'invalid_grant', error_description: description } });

test('a guest the server will not sign in again is told what happened: merged, waiting to be deleted, banned, or simply signed out (control: other errors pass through)', async () => {
  const cases: Array<{ why: string; code: string; change: string }> = [
    { why: 'account_merged', code: 'account_merged', change: 'merged' },
    { why: 'account_deletion_pending', code: 'account_deletion_pending', change: 'deletion_pending' },
    { why: 'sanctioned', code: 'sanctioned', change: 'sanctioned' },
    { why: 'the key was revoked', code: 'signed_out', change: 'signed_out' },
  ];
  for (const c of cases) {
    const rig = await expiringGuest((n) => (n >= 2 ? refusal(c.why) : null));
    try {
      await rig.krtu.signInAsGuest(BIRTH);
      await assert.rejects(rig.krtu.getStatus(), (err: { code?: string }) => err.code === c.code, c.why);
      assert.ok(rig.changes.some((x) => x.type === c.change), `${c.why}: ${c.change} was told`);
      assert.equal(rig.krtu.player, null);
    } finally {
      await rig.krtu.shutdown();
    }
  }
  const other = await expiringGuest((n) => (n >= 2 ? { status: 500, json: { error: 'server_error', error_description: 'down' } } : null));
  try {
    await other.krtu.signInAsGuest(BIRTH);
    await assert.rejects(other.krtu.getStatus(), (err: { code?: string }) => err.code === 'server_error');
    assert.notEqual(other.krtu.player, null, 'a server failure does not sign the guest out');
  } finally {
    await other.krtu.shutdown();
  }
});
