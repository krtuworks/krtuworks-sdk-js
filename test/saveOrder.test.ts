import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KrtuworksError } from '../src/errors.js';
import { Files } from '../src/files.js';
import { memoryStore, type KrtuStore } from '../src/store.js';
import type { PendingUpload } from '../src/files/model.js';

const OPTS = { clientId: 'c', slug: 'g', platform: 'WEB', build: '1' } as never;
const enc = (s: string) => new TextEncoder().encode(s);

/** A server that takes saves only while `online`; it records what reached it. */
function rig(store: KrtuStore = memoryStore()) {
  const state = { online: false, landed: [] as string[] };
  const api = {
    player: async (_path: string, call: { method?: string; body?: BodyInit }) => {
      if (!state.online) throw new KrtuworksError('network_error', 'offline');
      if (call.method === 'PUT') {
        state.landed.push(new TextDecoder().decode(call.body as Uint8Array));
        return { status: 201, json: { file: { id: `fv_${state.landed.length}`, slot: 's' } }, headers: new Headers() };
      }
      throw new KrtuworksError('upload_not_found', 'no such upload', 404);
    },
  };
  const files = new Files(OPTS, api as never, store, () => 'pw_aaaaaaaa', () => 1, () => false);
  return { state, files, store };
}

/** Runs `work` with the device clock `shiftMs` ahead; the clock is the real one again after it. */
async function withClockShift<T>(shiftMs: number, work: () => Promise<T>): Promise<T> {
  const real = Date.now;
  Date.now = () => real() + shiftMs;
  try {
    return await work();
  } finally {
    Date.now = real;
  }
}

test('a clock set ahead and corrected when the network returns does not let an older save replace the newer one (control: a right clock)', async () => {
  for (const shift of [0, 2 * 3600_000]) {
    const { state, files } = rig();
    const first = await withClockShift(shift, () => files.save('s', enc('LEVEL 5'), { base: null }).catch((e: KrtuworksError) => e.code));
    assert.equal(first, 'network_error');
    state.online = true;
    const second = await files.save('s', enc('LEVEL 9'), { base: null }).then(() => 'saved', (e: KrtuworksError) => e.code);
    assert.equal(second, 'saved', `shift ${shift}: the newer save is not refused`);
    await files.resume();
    assert.deepEqual(state.landed, ['LEVEL 9'], `shift ${shift}: the older save never lands`);
  }
});

test('a clock set back after a save does not put the next save before it', async () => {
  const { state, files } = rig();
  await files.save('s', enc('NEW'), { base: null }).catch(() => undefined);
  await withClockShift(-3 * 3600_000, async () => {
    state.online = true;
    await files.save('s', enc('NEWER'), { base: null });
  });
  assert.deepEqual(state.landed, ['NEWER']);
});

test('a save waiting from a version that did not number its saves is older than a new one, whatever its clock says', async () => {
  const { state, files, store } = rig();
  const legacy: PendingUpload = {
    uploadId: 'legacy-1',
    owner: 'pw_aaaaaaaa',
    slot: 's',
    device: null,
    base: null,
    conditional: true,
    sha256: 'x',
    bytes: enc('OLD LEGACY'),
    deviceInfo: null,
    savedAt: Date.now() + 5 * 3600_000,
    seq: 1,
    v: 2,
  };
  await store.set('krtu:c:upload:legacy-1', legacy);
  state.online = true;
  await files.save('s', enc('NEW'), { base: null });
  assert.deepEqual(state.landed, ['NEW']);
  assert.deepEqual(await store.keys('krtu:c:upload:'), [], 'the older waiting save is gone');
});

test('the order counts on after saves were sent, in two tabs and after a restart (control: lanes count apart)', async () => {
  const store = memoryStore();
  const a = rig(store);
  const b = rig(store);
  a.state.online = b.state.online = true;
  const orders = async () => (await store.keys('krtu:c:uploadOrder:')).sort().map(async (k) => [k.slice('krtu:c:uploadOrder:'.length), await store.get(k)] as const);
  await a.files.save('s', enc('1'), { base: null });
  await b.files.save('s', enc('2'), { base: null });
  await Promise.all([a.files.save('s', enc('3'), { base: null }).catch(() => undefined), b.files.save('s', enc('4'), { base: null }).catch(() => undefined)]);
  const restarted = rig(store);
  restarted.state.online = true;
  await restarted.files.save('s', enc('5'), { base: null });
  await restarted.files.save('other', enc('x'), { base: null });
  const counts = Object.fromEntries(await Promise.all(await orders()));
  assert.equal(counts['["pw_aaaaaaaa","s",null]'], 5, 'five saves of the lane, each its own number');
  assert.equal(counts['["pw_aaaaaaaa","other",null]'], 1);
});

test('a save the store could not take leaves the order as it was and the next one still goes', async () => {
  const inner = memoryStore();
  let failing = false;
  const store: KrtuStore = { ...inner, get: inner.get, keys: inner.keys, delete: inner.delete, set: async (k, v) => (failing ? Promise.reject(new Error('QuotaExceededError')) : inner.set(k, v)) };
  const { state, files } = rig(store);
  state.online = true;
  await files.save('s', enc('1'), { base: null });
  failing = true;
  await assert.rejects(files.save('s', enc('2'), { base: null }));
  failing = false;
  await files.save('s', enc('3'), { base: null });
  assert.deepEqual(state.landed, ['1', '3']);
});

test('a deleted account takes its order counters with it', async () => {
  const { files, store } = rig();
  await files.save('s', enc('1'), { base: null }).catch(() => undefined);
  assert.equal((await store.keys('krtu:c:uploadOrder:')).length, 1);
  await files.drop('pw_aaaaaaaa');
  assert.deepEqual(await store.keys('krtu:c:uploadOrder:'), []);
});
