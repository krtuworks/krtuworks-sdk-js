import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Clock } from '../src/clock.js';
import { send } from '../src/transport.js';

test('an answer to an older request never takes back what a newer request taught (control: the newer one, and one without a send time, are taken)', () => {
  const clock = new Clock();
  const now = Date.now();
  const at = (offsetMs: number) => new Date(now + offsetMs).toISOString();
  clock.noteServerTime(at(10_000), 100);
  assert.ok(Math.abs(clock.serverOffsetMs! - 10_000) < 50);
  // Sent before the first, answered after it: its older reading is dropped.
  clock.noteServerTime(at(2_000), 50);
  assert.ok(Math.abs(clock.serverOffsetMs! - 10_000) < 50);
  // Control: sent later, taken; sent at the same moment (Date header and body of one answer), taken; no send time, taken.
  clock.noteServerTime(at(20_000), 100);
  assert.ok(Math.abs(clock.serverOffsetMs! - 20_000) < 50);
  clock.noteServerTime(at(30_000), 200);
  assert.ok(Math.abs(clock.serverOffsetMs! - 30_000) < 50);
  clock.noteServerTime(at(5_000));
  assert.ok(Math.abs(clock.serverOffsetMs! - 5_000) < 50);
});

test('the transport stamps each request with its send time: a slow answer to an earlier request leaves the offset of a later one (control: in order, the later answer wins)', async () => {
  const clock = new Clock();
  const answers: Array<(r: Response) => void> = [];
  const fetchFn = (() => new Promise<Response>((resolve) => answers.push(resolve))) as unknown as typeof fetch;
  const reply = (ms: number) => new Response(JSON.stringify({ serverTime: new Date(Date.now() + ms).toISOString() }), { headers: { 'content-type': 'application/json' } });
  const first = send(fetchFn, clock, 'https://x.test/a', { method: 'GET', headers: {} } as never);
  await new Promise((resolve) => setTimeout(resolve, 5));
  const second = send(fetchFn, clock, 'https://x.test/b', { method: 'GET', headers: {} } as never);
  answers[1]!(reply(60_000));
  await second;
  answers[0]!(reply(1_000));
  await first;
  assert.ok(Math.abs(clock.serverOffsetMs! - 60_000) < 100, 'the older request answered last did not move the offset');
  const third = send(fetchFn, clock, 'https://x.test/c', { method: 'GET', headers: {} } as never);
  answers[2]!(reply(2_000));
  await third;
  assert.ok(Math.abs(clock.serverOffsetMs! - 2_000) < 100);
});
