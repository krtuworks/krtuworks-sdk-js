import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { BotDrawError, createServerBots } from '../src/server/index.js';
import { KrtuworksError } from '../src/errors.js';

const SLUG = 'buried';
const bot = (n: number) => ({ subject: `bot_${n}`, username: `Bot ${n}`, picture: n % 2 ? `https://img.example/${n}.png` : null, country: 'TR', joinedOn: '2026-01-02' });

/** A stand-in for the token endpoint and the draw route; `lose` drops the next draw answer after the server drew. */
function stand(options: { onDraw?: (body: any) => { status: number; json: unknown } | null } = {}) {
  const calls: Array<{ url: string; auth: string | null; body: any }> = [];
  const drawn = new Map<string, { count: number; bots: unknown[] }>();
  let next = 1;
  let lose = 0;
  let tokens = 0;
  const fake: typeof fetch = async (input, init) => {
    const url = String(input);
    const headers = new Headers(init?.headers as HeadersInit);
    const raw = init?.body;
    const body = typeof raw === 'string' ? (raw.startsWith('{') ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw))) : raw instanceof URLSearchParams ? Object.fromEntries(raw) : null;
    calls.push({ url, auth: headers.get('authorization'), body });
    const json = (status: number, value: unknown) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
    if (url.endsWith('/oidc/token')) {
      tokens += 1;
      return json(200, { access_token: `tok_${tokens}`, expires_in: 600, token_type: 'Bearer' });
    }
    const special = options.onDraw?.(body);
    if (special) return json(special.status, special.json);
    let kept = drawn.get(body.drawId);
    if (!kept) {
      kept = { count: body.count, bots: Array.from({ length: Math.min(body.count, 3) }, () => bot(next++)) };
      drawn.set(body.drawId, kept);
    }
    if (lose > 0) {
      lose -= 1;
      throw new TypeError('connection reset');
    }
    return json(200, { bots: kept.bots, requested: body.count, available: 3 });
  };
  return { fake, calls, loseNext: () => (lose += 1), tokens: () => tokens };
}

test('a draw sends the count and exclude with a server token got from the credential, and gives the bots, the drawId and the pool size (control: a short pool is not an error)', async () => {
  const s = stand();
  const bots = createServerBots({ slug: SLUG, credential: { clientId: 'cid', clientSecret: 'sec' }, fetch: s.fake });
  const first = await bots.draw({ count: 2, exclude: ['bot_9'] });
  assert.equal(first.bots.length, 2);
  assert.deepEqual(first.bots[0], bot(1));
  assert.equal(first.bots[1]!.picture, null);
  assert.equal(first.requested, 2);
  assert.equal(first.available, 3);
  assert.match(first.drawId, /^[0-9a-f]{8}-[0-9a-f]{4}-7/);
  const token = s.calls[0]!;
  assert.ok(token.url.endsWith('/oidc/token'));
  assert.equal(token.auth, `Basic ${btoa('cid:sec')}`);
  assert.equal(token.body.grant_type, 'client_credentials');
  assert.equal(token.body.resource, 'https://dev.krtuworks.com');
  assert.equal(token.body.scope, 'app:server');
  const drawCall = s.calls[1]!;
  assert.equal(drawCall.url, `https://dev.krtuworks.com/v1/apps/${SLUG}/bots/draw`);
  assert.equal(drawCall.auth, 'Bearer tok_1');
  assert.deepEqual(drawCall.body, { drawId: first.drawId, count: 2, exclude: ['bot_9'] });
  // The token is kept for the next draw.
  await bots.draw({ count: 1 });
  assert.equal(s.tokens(), 1);
  // Control: more than the pool holds gives a shorter list and says so.
  const many = await bots.draw({ count: 10 });
  assert.equal(many.bots.length, 3);
  assert.equal(many.requested, 10);
});

test('a draw whose answer was lost is repeated with the error\'s drawId and gives the same bots (control: a fresh call draws anew)', async () => {
  const s = stand();
  const bots = createServerBots({ slug: SLUG, credential: { clientId: 'a', clientSecret: 'b' }, fetch: s.fake });
  s.loseNext();
  let lost: unknown;
  try {
    await bots.draw({ count: 2 });
  } catch (err) {
    lost = err;
  }
  assert.ok(lost instanceof BotDrawError);
  assert.ok(lost instanceof KrtuworksError);
  assert.equal((lost as BotDrawError).code, 'network_error');
  const again = await bots.draw({ count: 2, drawId: (lost as BotDrawError).drawId });
  assert.deepEqual(again.bots.map((b) => b.subject), ['bot_1', 'bot_2']);
  assert.equal(again.drawId, (lost as BotDrawError).drawId);
  const fresh = await bots.draw({ count: 2 });
  assert.deepEqual(fresh.bots.map((b) => b.subject), ['bot_3', 'bot_4']);
});

test('the server\'s refusals come back with their codes and the drawId; 503 is retryable, a permanent refusal is not', async () => {
  const cases: Array<[number, string, boolean]> = [
    [403, 'bot_pool_not_enabled', false],
    [403, 'insufficient_scope', false],
    [409, 'draw_id_reused', false],
    [409, 'draw_id_expired', false],
    [503, 'service_unavailable', true],
  ];
  for (const [status, code, retryable] of cases) {
    const s = stand({ onDraw: () => ({ status, json: { error: { code, message: code } } }) });
    const bots = createServerBots({ slug: SLUG, credential: { clientId: 'a', clientSecret: 'b' }, fetch: s.fake });
    const err = await bots.draw({ count: 1 }).then(
      () => null,
      (e: unknown) => e,
    );
    assert.ok(err instanceof BotDrawError, code);
    assert.equal(err.code, code);
    assert.equal(err.status, status);
    assert.equal(err.retryable, retryable, code);
    assert.match(err.drawId, /^[0-9a-f]{8}-/);
  }
});

test('a token the server refused is asked for again once; invalid input never leaves the process (control: valid input goes out)', async () => {
  let refused = true;
  const s = stand({ onDraw: () => (refused ? ((refused = false), { status: 401, json: { error: { code: 'invalid_token', message: 'x' } } }) : null) });
  const bots = createServerBots({ slug: SLUG, credential: { clientId: 'a', clientSecret: 'b' }, fetch: s.fake });
  assert.equal((await bots.draw({ count: 1 })).bots.length, 1);
  assert.equal(s.tokens(), 2);
  const sent = s.calls.length;
  await assert.rejects(bots.draw({ count: 0 }), TypeError);
  await assert.rejects(bots.draw({ count: 101 }), TypeError);
  await assert.rejects(bots.draw({ count: 1, drawId: 'not-a-uuid' }), TypeError);
  await assert.rejects(bots.draw({ count: 1, exclude: Array.from({ length: 501 }, (_, i) => `b${i}`) }), TypeError);
  assert.equal(s.calls.length, sent);
});

test('the credential comes from the environment when none is given, an explicit one wins, none is refused', async () => {
  const env = (globalThis as unknown as { process: { env: Record<string, string | undefined> } }).process.env;
  const before = { id: env.KRTU_SERVER_CLIENT_ID, secret: env.KRTU_SERVER_CLIENT_SECRET };
  try {
    delete env.KRTU_SERVER_CLIENT_ID;
    delete env.KRTU_SERVER_CLIENT_SECRET;
    assert.throws(() => createServerBots({ slug: SLUG }), TypeError);
    env.KRTU_SERVER_CLIENT_ID = 'envid';
    env.KRTU_SERVER_CLIENT_SECRET = 'envsecret';
    const a = stand();
    await createServerBots({ slug: SLUG, fetch: a.fake }).draw({ count: 1 });
    assert.equal(a.calls[0]!.auth, `Basic ${btoa('envid:envsecret')}`);
    const b = stand();
    await createServerBots({ slug: SLUG, credential: { clientId: 'x', clientSecret: 'y' }, fetch: b.fake }).draw({ count: 1 });
    assert.equal(b.calls[0]!.auth, `Basic ${btoa('x:y')}`);
  } finally {
    if (before.id === undefined) delete env.KRTU_SERVER_CLIENT_ID;
    else env.KRTU_SERVER_CLIENT_ID = before.id;
    if (before.secret === undefined) delete env.KRTU_SERVER_CLIENT_SECRET;
    else env.KRTU_SERVER_CLIENT_SECRET = before.secret;
  }
});

function files(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) files(full, out);
    else if (/\.(ts|js)$/.test(name)) out.push(full);
  }
  return out;
}

test('nothing a player or browser build reaches contains the server helper: no file outside the server folder names it or the draw route; the package keeps it off the browser (control: the server folder has it)', () => {
  const root = path.resolve(import.meta.dirname, '..');
  const serverDir = path.join(root, 'src', 'server');
  const roots = [path.join(root, 'src'), path.join(root, 'dist')].filter((d) => existsSync(d));
  const hits: string[] = [];
  let control = 0;
  for (const dir of roots) {
    for (const file of files(dir)) {
      const text = readFileSync(file, 'utf8');
      const inServer = file.startsWith(serverDir) || file.startsWith(path.join(root, 'dist', 'server'));
      const mentions = /bots\/draw|\.\/server\/|\/server\/index/.test(text);
      if (inServer && /bots\/draw/.test(text)) control += 1;
      if (!inServer && mentions) hits.push(path.relative(root, file));
    }
  }
  assert.ok(control > 0, 'control: the server folder has the draw route');
  assert.deepEqual(hits, []);
  const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.exports['./server'].browser, null);
  assert.ok(pkg.exports['./server'].node);
  assert.equal(pkg.exports['.'].browser, undefined);
  assert.equal(pkg.exports['./ui'].import.includes('server'), false);
});
