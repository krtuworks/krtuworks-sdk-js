import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Krtuworks } from '../src/client.js';
import { registerPlatform, platformOf, platformNames } from '../src/platforms.js';
import { platformProblems } from '../src/validator.js';
import { memoryStore } from '../src/store.js';
import { APP, FakeServer, guestRoutes, options } from './fakeServer.js';

const LICENCE = { sku: 'base', source: 'ATARI', status: 'ACTIVE', checked: false, platformProductId: '9' };

function atariServer() {
  const server = new FakeServer();
  guestRoutes(server);
  server.on('GET', '/v1/apps/buried/config', () => ({
    json: { appId: 'app_x', environment: 'TEST', platform: 'ATARI', version: '1.0', config: {}, switches: [], serverTime: new Date().toISOString() },
  }));
  server.on('GET', '/v1/me/entitlements', () => ({ json: { entitlements: [LICENCE], serverTime: new Date().toISOString() } }));
  return server;
}

async function launch(server: FakeServer, platform: string) {
  const krtu = await Krtuworks.initialize({ ...options(server, { store: memoryStore(), platform }), config: { ...APP, type: 'GAME' } });
  await krtu.signInAsGuest({ birthDate: '2000-01-01', acceptedTerms: 'TERMS:v1 PRIVACY:v2' });
  await krtu.ready();
  return krtu;
}

test('a platform invented in this test works end to end with no change to the SDK: the validator knows it and the launch reads its licences', async () => {
  const take = registerPlatform({ name: 'ATARI', kind: 'console', signIn: 'device-code', ticket: false, licences: true });
  try {
    assert.deepEqual(platformProblems('ATARI', 'native', undefined), []);
    assert.equal(platformOf('ATARI')?.signIn, 'device-code');
    const server = atariServer();
    const krtu = await launch(server, 'ATARI');
    assert.equal(server.count('GET', '/v1/me/entitlements'), 1);
    assert.equal(krtu.ownsDlc('base'), true);
    await krtu.shutdown();
  } finally {
    take();
  }
  assert.equal(platformOf('ATARI'), undefined);
});

test('control: a platform without licences reads none, and a platform nobody registered is refused by the validator and given no traits', async () => {
  const take = registerPlatform({ name: 'ATARI', kind: 'console', signIn: 'device-code', ticket: false, licences: false });
  try {
    const server = atariServer();
    const krtu = await launch(server, 'ATARI');
    assert.equal(server.count('GET', '/v1/me/entitlements'), 0);
    await krtu.shutdown();
  } finally {
    take();
  }
  assert.equal(platformProblems('ATARI', 'native', undefined).length, 1);
  assert.equal(platformOf('ATARI'), undefined);
  assert.equal(platformProblems('STEAM', 'native', undefined).length, 0);
  assert.ok(platformNames().includes('STEAM'));
});

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return path.endsWith('.ts') ? [path] : [];
  });
}

const NAMES = ['STEAM', 'EPIC', 'XBOX', 'PLAYSTATION', 'NINTENDO', 'IOS', 'ANDROID', 'WEB', 'WINDOWS', 'MACOS', 'LINUX'];

/** The one source file that may name a platform: the descriptor table. */
const ALLOWED = new Set(['platforms.ts']);

test('no core file compares a platform name (control: the scan finds the comparison it is aimed at)', () => {
  const compare = new RegExp(`(===|!==|==|!=)\\s*['"](${NAMES.join('|')})['"]|['"](${NAMES.join('|')})['"]\\s*(===|!==)`);
  const found: string[] = [];
  for (const file of sources(new URL('../src', import.meta.url).pathname)) {
    if (ALLOWED.has(file.split('/').pop()!)) continue;
    const lines = readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, i) => {
      if (compare.test(line)) found.push(`${file}:${i + 1}`);
    });
  }
  assert.deepEqual(found, []);
  assert.ok(compare.test("if (options.platform === 'STEAM') go();"));
  assert.ok(!compare.test("if (options.platform.licences) go();"));
});
