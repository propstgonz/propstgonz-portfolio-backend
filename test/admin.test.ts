// Starts the real server against the test Mongo and calls it like the web does.
import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { collections } from '../src/db.ts';
import { testDatabase } from './helpers.ts';

const { url, client, db } = testDatabase('admin');
const { blogposts, sessions } = collections(db);
const PASSWORD = 'una contraseña larga';

let root: string;
let portfolio: string;
let server: ChildProcess;
let base: string;

const createUser = (name: string, password: string, repeated = password) =>
  execFileSync(process.execPath, ['src/create-user.ts', name], {
    input: `${password}\n${repeated}\n`,
    env: { ...process.env, DATABASE_URL: url },
    encoding: 'utf8',
    stdio: 'pipe',
  });

async function call(method: string, route: string, options: { body?: unknown; headers?: Record<string, string> } = {}) {
  const { body, headers } = options;
  const raw = body instanceof Buffer;
  const res = await fetch(base + route, {
    method,
    headers: { 'x-api-key': 'key', ...(body && !raw ? { 'content-type': 'application/json' } : {}), ...headers },
    body: raw ? new Uint8Array(body) : body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : undefined };
}

const login = (user: unknown, password: string, ip: string) =>
  call('POST', '/login', { body: { user, password }, headers: { 'x-client-ip': ip } });

before(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'portfolio-'));
  portfolio = path.join(root, 'portfolio');
  await mkdir(path.join(portfolio, 'bucket/posts/1488'), { recursive: true });
  await writeFile(path.join(portfolio, 'bucket/posts/1488/mmm.png'), 'png'); // the migration moves it
  await writeFile(path.join(portfolio, 'bucket/posts/uno.md'), "---\ntitle: 'Uno'\n---\ntexto\n");
  await mkdir(path.join(root, 'legacy'));
  await writeFile(path.join(root, 'legacy/counter.json'), '{"count":1}');
  await db.dropDatabase();
  await blogposts.insertOne({ url: 'https://bucket.baronette.es/posts/uno.md' });

  const probe = createServer().listen(0);
  await once(probe, 'listening');
  const { port } = probe.address() as AddressInfo;
  probe.close();
  base = `http://localhost:${port}`;
  server = spawn(process.execPath, ['src/index.ts'], {
    env: {
      ...process.env,
      API_KEY: 'key',
      DATABASE_URL: url,
      PORT: String(port),
      PORTFOLIO_DIR: portfolio,
      LEGACY_DIR: path.join(root, 'legacy'),
      METRICS_REPORT_TO: '',
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  for await (const chunk of server.stdout!) if (String(chunk).includes('Listening')) break;

  createUser('admin', PASSWORD);
});

after(async () => {
  server.kill();
  await db.dropDatabase();
  await client.close();
  await rm(root, { recursive: true, force: true });
});

test('login, session and logout', async () => {
  const wrong = await login('admin', 'no es esta', '203.0.113.1');
  const unknown = await login('nadie', PASSWORD, '203.0.113.1');
  assert.deepEqual([wrong.status, wrong.body], [401, { error: 'Usuario o contraseña incorrectos' }]);
  assert.deepEqual(unknown, wrong);
  assert.equal((await login({ $ne: null }, PASSWORD, '203.0.113.1')).status, 401);

  const { status, body } = await login('admin', PASSWORD, '203.0.113.1');
  assert.equal(status, 200);
  const headers = { 'x-session': body.token };
  assert.deepEqual((await call('GET', '/admin/me', { headers })).body, { user: 'admin' });
  assert.equal(await sessions.findOne({ _id: body.token }), null); // only its hash is stored

  assert.equal((await call('GET', '/admin/me')).status, 401);
  assert.equal((await call('GET', '/admin/me', { headers: { ...headers, 'x-api-key': 'no' } })).status, 401);

  assert.equal((await call('POST', '/admin/logout', { headers })).status, 204);
  assert.equal((await call('GET', '/admin/me', { headers })).status, 401);
});

test('5 failures block the IP, also when they arrive at once', async () => {
  const burst = await Promise.all(Array.from({ length: 12 }, () => login('admin', 'mal', '203.0.113.2')));
  assert.equal(burst.filter((r) => r.status === 401).length, 5);
  assert.equal(burst.filter((r) => r.status === 429).length, 7);
  assert.equal((await login('admin', PASSWORD, '203.0.113.2')).status, 429);
  assert.equal((await login('admin', PASSWORD, '203.0.113.3')).status, 200);

  // A good login clears the count
  for (let i = 0; i < 4; i++) await login('admin', 'mal', '203.0.113.4');
  assert.equal((await login('admin', PASSWORD, '203.0.113.4')).status, 200);
  assert.equal((await login('admin', 'mal', '203.0.113.4')).status, 401);
});

test('an expired session is not valid, even before Mongo drops it', async () => {
  const { body } = await login('admin', PASSWORD, '203.0.113.5');
  await sessions.updateMany({}, { $set: { expiresAt: new Date(Date.now() - 1000) } });
  assert.equal((await call('GET', '/admin/me', { headers: { 'x-session': body.token } })).status, 401);
});

test('a new password replaces the user and closes the sessions', async () => {
  const { body } = await login('admin', PASSWORD, '203.0.113.6');
  assert.throws(() => createUser('otro', 'corta'), /12 caracteres/);
  assert.throws(() => createUser('otro', PASSWORD, `${PASSWORD}x`), /no coinciden/);
  createUser('otro', 'otra contraseña larga');

  assert.equal((await call('GET', '/admin/me', { headers: { 'x-session': body.token } })).status, 401);
  assert.equal((await login('admin', PASSWORD, '203.0.113.6')).status, 401);
  assert.equal((await login('otro', 'otra contraseña larga', '203.0.113.6')).status, 200);
  createUser('admin', PASSWORD);
});
