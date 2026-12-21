import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Krtuworks } from '../src/client.js';
import { clipTail, clipText, wellFormed } from '../src/text.js';
import { FakeServer, guestRoutes, options } from './fakeServer.js';
import { memoryStore } from '../src/store.js';

const FACE = '\u{1F600}';

test('text is cut on characters, never between the halves of a pair (control: plain text is cut where asked)', () => {
  assert.equal(clipText('abcdef', 3), 'abc');
  assert.equal(clipText('ab' + FACE, 3), 'ab');
  assert.equal(clipText('ab' + FACE, 4), 'ab' + FACE);
  assert.equal(clipTail('abcdef', 3), 'def');
  assert.equal(clipTail(FACE + 'ab', 3), 'ab');
  assert.equal(clipTail(FACE + 'ab', 4), FACE + 'ab');
  for (let n = 1; n <= 6; n += 1) {
    const out = clipText((FACE + 'x').repeat(5), n);
    assert.equal(out, wellFormed(out), `cut at ${n} is whole`);
    const tail = clipTail((FACE + 'x').repeat(5), n);
    assert.equal(tail, wellFormed(tail), `tail of ${n} is whole`);
  }
});

test('a half pair and a NUL are replaced or dropped (control: a whole pair stays)', () => {
  assert.equal(wellFormed('a\ud83dz'), 'a�z');
  assert.equal(wellFormed('a\ude00z'), 'a�z');
  assert.equal(wellFormed('a\u0000b'), 'ab');
  assert.equal(wellFormed(`a${FACE}b`), `a${FACE}b`);
});

test('an error message cut at the limit through a pair reaches the server whole (control: the same message cut elsewhere)', async () => {
  // 'Error: ' takes 7 of the 500 units: the pair starts at unit 499 in the first message, 500 in the control.
  for (const [message, length] of [['x'.repeat(492) + FACE, 499], ['x'.repeat(493) + FACE, 500]] as const) {
    const server = new FakeServer();
    guestRoutes(server);
    server.on('GET', '/v1/config', () => ({ json: { modules: {}, config: {} } }));
    const seen: string[] = [];
    server.on('POST', '/v1/events', (call) => {
      const body = JSON.parse(new TextDecoder().decode(call.raw));
      for (const e of body.events) if (e.type === 'error') seen.push(e.data.message);
      return { json: { batchId: body.batchId, accepted: body.events.map((e: { id: string }) => e.id), duplicate: [], rejected: [], retry: [], telemetry: true } };
    });
    const krtu = await Krtuworks.initialize(options(server, { store: memoryStore() }));
    await krtu.signInAsGuest({ birthDate: '2000-01-01', acceptedTerms: 'TERMS:v1 PRIVACY:v2' });
    await krtu.ready();
    krtu.error(new Error(message));
    await krtu.flush();
    const sent = seen.find((m) => m.startsWith('Error: xx'));
    assert.ok(sent, 'the error event arrived');
    assert.equal(sent, wellFormed(sent), 'no half of a pair');
    assert.equal(sent.length, length);
  }
});
