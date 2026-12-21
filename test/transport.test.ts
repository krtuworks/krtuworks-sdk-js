import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { Clock } from '../src/clock.js';
import { isKrtuworksError } from '../src/errors.js';
import { REQUEST_TIMEOUT_MS, send, timeoutFor } from '../src/transport.js';

const URL_ = 'https://dev.krtuworks.com/v1/me/progress';

async function refusal(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (err) {
    return isKrtuworksError(err) ? `${err.code}: ${err.message}` : String(err);
  }
  return 'answered';
}

test('a call whose answer never comes ends within its time (control: a quick answer is read)', async () => {
  let signal: AbortSignal | undefined;
  const silent: typeof fetch = (_input, init) => {
    signal = init?.signal ?? undefined;
    return new Promise(() => undefined);
  };
  const started = Date.now();
  const said = await refusal(send(silent, new Clock(), URL_, { method: 'POST', timeoutMs: 50 }));
  assert.match(said, /^network_error: No answer from dev\.krtuworks\.com/);
  assert.ok(Date.now() - started < 2000);
  assert.equal(signal?.aborted, true, 'the transport was told to stop');

  const quick: typeof fetch = async () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
  const answer = await send(quick, new Clock(), URL_, { method: 'POST', timeoutMs: 50 });
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.json, { ok: true });
});

test('an answer whose body stops halfway ends within the same time, and so does a transport that ignores the signal', async () => {
  const stalled: typeof fetch = async () =>
    new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode('{"ok":')) }), { status: 200, headers: { 'content-type': 'application/json' } });
  assert.match(await refusal(send(stalled, new Clock(), URL_, { method: 'GET', timeoutMs: 50 })), /^network_error: The answer from dev\.krtuworks\.com was cut/);

  const deaf: typeof fetch = () => new Promise(() => undefined);
  assert.match(await refusal(send(deaf, new Clock(), URL_, { method: 'GET', timeoutMs: 50 })), /^network_error/);
});

test('a big upload is given time for its size, a small call keeps the base time (control: a silent big upload still ends)', async () => {
  assert.equal(timeoutFor(0), REQUEST_TIMEOUT_MS);
  assert.ok(timeoutFor(32 * 1024 * 1024) > 8 * 60_000 && timeoutFor(32 * 1024 * 1024) < 10 * 60_000);
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    for (const [bytes, aborted] of [[100, 31_000], [8 * 1024 * 1024, 31_000]] as const) {
      let signal: AbortSignal | undefined;
      const silent: typeof fetch = (_input, init) => {
        signal = init?.signal ?? undefined;
        return new Promise(() => undefined);
      };
      const call = refusal(send(silent, new Clock(), URL_, { method: 'PUT', body: new Uint8Array(bytes) }));
      mock.timers.tick(aborted);
      await Promise.resolve();
      assert.equal(signal?.aborted, bytes < 1000, `${bytes} bytes after ${aborted} ms`);
      mock.timers.tick(timeoutFor(bytes));
      assert.match(await call, /^network_error/);
      assert.equal(signal?.aborted, true);
    }
  } finally {
    mock.timers.reset();
  }
});

test('an answer that announces its size is given the time the size needs', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    let release: (() => void) | undefined;
    const slow: typeof fetch = async () =>
      new Response(
        new ReadableStream({
          start: (c) => {
            release = () => {
              c.enqueue(new Uint8Array(4));
              c.close();
            };
          },
        }),
        { status: 200, headers: { 'content-length': String(20 * 1024 * 1024), 'content-type': 'application/octet-stream' } },
      );
    const call = send(slow, new Clock(), URL_, { method: 'GET', bytes: true });
    await new Promise<void>((r) => setImmediate(r));
    mock.timers.tick(60_000);
    release?.();
    const answer = await call;
    assert.equal(answer.status, 200, 'a 20 MB answer that takes a minute is not cut');
  } finally {
    mock.timers.reset();
  }
});
