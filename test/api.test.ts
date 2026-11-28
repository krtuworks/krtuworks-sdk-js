import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Api } from '../src/api.js';
import { Clock } from '../src/clock.js';
import { resolveOptions } from '../src/config.js';
import { isKrtuworksError } from '../src/errors.js';
import { Identity, type IdentityChange } from '../src/identity.js';
import { memoryStore } from '../src/store.js';
import { FakeServer, guestRoutes, options } from './fakeServer.js';

const GUEST = 'pw_guest_aaaaaaaaaaaa';

async function rig(server: FakeServer) {
  guestRoutes(server);
  const store = memoryStore();
  const opts = resolveOptions({ ...options(server), store });
  const clock = new Clock();
  const identity = new Identity({ opts, store, fetch: server.fetch, clock });
  await identity.signInAsGuest({ birthDate: '2000-01-01', acceptedTerms: 'TERMS:v1 PRIVACY:v1' });
  const changes: IdentityChange[] = [];
  identity.onChange((change) => changes.push(change));
  return { api: new Api(opts, identity, server.fetch, clock), identity, changes };
}

const refusal = (code: string, extra: Record<string, unknown> = {}) => ({ status: 401, json: { error: { code, message: 'x' }, ...extra } });

test('an account_merged or account_deleted answer to the call retried after a refresh is told to the identity (control: a 200 after the refresh changes nothing)', async () => {
  for (const code of ['account_merged', 'account_deleted', null] as const) {
    const server = new FakeServer();
    const { api, identity, changes } = await rig(server);
    let calls = 0;
    server.on('GET', '/v1/me/status', () => {
      calls += 1;
      if (calls === 1) return refusal('token_expired');
      return code ? refusal(code, { mergedInto: 'pw_target_cccccccccccc' }) : { json: { ok: true } };
    });
    if (code) {
      await assert.rejects(api.player('/v1/me/status'), (e: unknown) => isKrtuworksError(e, code === 'account_merged' ? 'account_merged' : 'context_changed'));
      assert.equal(identity.player, null, `${code}: the player is signed out`);
      assert.deepEqual(changes.map((c) => c.type), code === 'account_merged' ? ['merged'] : ['signed_out']);
      assert.equal(calls, 2, 'refreshed once, no second retry');
    } else {
      const answer = await api.player('/v1/me/status');
      assert.equal(answer.status, 200);
      assert.equal(identity.player?.subject, GUEST);
      assert.deepEqual(changes, []);
    }
  }
});
