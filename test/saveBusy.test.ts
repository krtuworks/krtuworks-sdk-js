import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KrtuworksError } from '../src/errors.js';
import { Files } from '../src/files.js';
import { memoryStore } from '../src/store.js';

const OPTS = { clientId: 'c', slug: 'g', platform: 'WEB', build: '1' } as never;
const enc = (s: string) => new TextEncoder().encode(s);
const text = (b: BodyInit | undefined) => new TextDecoder().decode(b as Uint8Array);

/**
 * A server whose first `busy` writes answer `503 storage_busy` before an upload record exists (nothing is kept, the upload id is unknown to it),
 * and whose 202 answers always have a record: the status says PENDING until `activate()`, then ACTIVATED.
 */
function rig(options: { busy?: number; pending?: boolean } = {}) {
  const state = { busy: options.busy ?? 0, landed: [] as string[], known: new Map<string, string>(), pendingFor: new Set<string>() };
  const api = {
    player: async (path: string, call: { method?: string; body?: BodyInit; headers?: Record<string, string> }) => {
      if (call.method === 'PUT') {
        if (state.busy > 0) {
          state.busy -= 1;
          throw new KrtuworksError('storage_busy', 'busy', 503, 5);
        }
        const id = call.headers!['idempotency-key'];
        state.landed.push(text(call.body));
        state.known.set(id, `fv_${state.landed.length}`);
        if (options.pending) {
          state.pendingFor.add(id);
          return { status: 202, json: { uploadId: id, status: 'PENDING', file: null, code: null }, headers: new Headers() };
        }
        return { status: 201, json: { file: { id: `fv_${state.landed.length}`, slot: 's' } }, headers: new Headers() };
      }
      if (!path.includes('/uploads/')) return { status: 200, json: { slots: [{ key: 's', file: { id: `fv_${state.landed.length}`, slot: 's' }, devices: [] }] }, headers: new Headers() };
      const id = path.split('/uploads/')[1];
      if (!state.known.has(id)) throw new KrtuworksError('upload_not_found', 'no such upload', 404);
      state.pendingFor.delete(id);
      return { status: 200, json: { uploadId: id, status: 'ACTIVATED', file: { id: state.known.get(id), generation: 1 }, code: null }, headers: new Headers() };
    },
  };
  const files = new Files(OPTS, api as never, memoryStore(), () => 'pw_aaaaaaaa', () => 1, () => false);
  return { state, files };
}

test('a save refused with storage_busy stays queued; a newer save with a version check replaces it (the server has no record of it), only the newer lands', async () => {
  const { state, files } = rig({ busy: 1 });
  const first = await files.save('s', enc('OLD'), { base: 'fil_aaaaaaaaaaaaaaaaaaaa' }).then(() => 'saved', (e: KrtuworksError) => `${e.code}:${e.keepsQueued}`);
  assert.equal(first, 'storage_busy:true');
  await files.save('s', enc('NEW'), { base: 'fil_aaaaaaaaaaaaaaaaaaaa' });
  assert.deepEqual(state.landed, ['NEW']);
});

test('control: a save without a version check refused with storage_busy is sent again with its id before the newer one, so the order of the saves is kept', async () => {
  const { state, files } = rig({ busy: 1 });
  const first = files.save('s', enc('OLD')).then(() => 'saved', (e: KrtuworksError) => e.code);
  await files.flushWrites();
  assert.equal(await first, 'storage_busy');
  const second = files.save('s', enc('NEW'));
  await files.flushWrites();
  await second;
  assert.deepEqual(state.landed, ['OLD', 'NEW']);
});

test('a 202 always names an upload the server can answer for: the status is asked and the save ends saved, never replaced', async () => {
  const { state, files } = rig({ pending: true });
  const saved = await files.save('s', enc('LEVEL'), { base: 'fil_aaaaaaaaaaaaaaaaaaaa' }).then(() => 'saved', (e: KrtuworksError) => e.code);
  assert.equal(saved, 'saved');
  assert.deepEqual(state.landed, ['LEVEL']);
});
