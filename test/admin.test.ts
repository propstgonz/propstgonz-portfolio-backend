// Starts the real server against the test Mongo and calls it like the web does.
import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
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

const signIn = async (ip: string) => ({ 'x-session': (await login('admin', PASSWORD, ip)).body.token });
const read = (file: string) => readFile(path.join(portfolio, file), 'utf8');
const trash = () => readdir(path.join(portfolio, 'papelera')).catch(() => []);

test('content: saving a whole section shows up in the public API, hidden entries do not', async () => {
  const headers = await signIn('203.0.113.7');
  const value = [{ q: 'una', a: 'sí' }, { q: 'oculta', a: 'no', hidden: true }];
  assert.equal((await call('PUT', '/admin/content/faq', { headers, body: { value } })).status, 200);
  assert.deepEqual((await call('GET', '/content')).body.faq, [value[0]]);
  assert.deepEqual((await call('GET', '/admin/content', { headers })).body.faq, value);

  const bad = await call('PUT', '/admin/content/faq', { headers, body: { value: [{ q: 'x' }] } });
  assert.deepEqual(bad.body, { error: 'Preguntas frecuentes, elemento 1, campo «Respuesta»: es obligatorio' });
  assert.equal((await call('PUT', '/admin/content/posts', { headers, body: { value: [] } })).status, 404);
});

test('posts and projects: create, edit, delete with a copy in the trash', async () => {
  const headers = await signIn('203.0.113.8');
  const post = { slug: 'nueva', title: 'Nueva', body: 'primera versión' };

  assert.equal((await call('POST', '/admin/posts', { headers, body: { ...post, slug: '../x' } })).status, 400);
  assert.deepEqual((await call('POST', '/admin/posts', { headers, body: post })).body, { ok: true });
  assert.equal((await call('POST', '/admin/posts', { headers, body: post })).status, 409);
  assert.match(await read('blog/nueva.md'), /primera versión/);

  const renamed = await call('PUT', '/admin/posts/nueva', { headers, body: { ...post, slug: 'otra' } });
  assert.equal(renamed.status, 400);
  await call('PUT', '/admin/posts/nueva', { headers, body: { ...post, body: 'segunda versión' } });
  assert.equal((await call('GET', '/posts/nueva')).body.body, 'segunda versión');
  assert.match(await read('blog/nueva.md'), /segunda versión/);

  // No trash, no delete
  await writeFile(path.join(portfolio, 'papelera'), 'a file where the folder goes');
  assert.equal((await call('DELETE', '/admin/posts/nueva', { headers })).status, 500);
  assert.equal((await call('GET', '/posts/nueva')).status, 200);
  await rm(path.join(portfolio, 'papelera'));

  assert.equal((await call('DELETE', '/admin/posts/nueva', { headers })).status, 200);
  assert.equal((await call('GET', '/posts/nueva')).status, 404);
  await assert.rejects(read('blog/nueva.md'));
  const [copy] = await trash();
  assert.match(copy, /^blog-nueva-.*\.md$/);
  assert.match(await read(`papelera/${copy}`), /segunda versión/);
});

test('project documentation and order', async () => {
  const headers = await signIn('203.0.113.9');
  const project = { slug: 'p', name: 'P', tagline: 't', description: 'd', highlights: ['h'], stack: ['s'], doc: '# Manual' };
  await call('POST', '/admin/projects', { headers, body: project });
  assert.match(await read('projects/p.md'), /highlights: \["h"\][\s\S]*# Manual/);

  const list = (await call('GET', '/projects')).body;
  assert.equal(list.at(-1).slug, 'p');
  assert.deepEqual([list.at(-1).hasDoc, 'doc' in list.at(-1), list[0].hasDoc], [true, false, false]);
  assert.equal((await call('GET', '/projects/p')).body.doc, '# Manual');

  const slugs = list.map((item: { slug: string }) => item.slug).reverse();
  assert.equal((await call('PUT', '/admin/projects-order', { headers, body: { slugs: slugs.slice(1) } })).status, 400);
  assert.equal((await call('PUT', '/admin/projects-order', { headers, body: { slugs } })).status, 200);
  assert.equal((await call('GET', '/projects')).body[0].slug, 'p');

  // Without doc (and as a draft) its copy goes to the trash, and the public API hides it
  await call('PUT', '/admin/projects/p', { headers, body: { ...project, doc: '', draft: true } });
  await assert.rejects(read('projects/p.md'));
  assert.ok((await trash()).some((name) => name.startsWith('projects-p-')));
  assert.equal((await call('GET', '/projects/p')).status, 404);
});

test('upload: the content has to be the image its name says', async () => {
  const session = await signIn('203.0.113.10');
  const upload = (name: string, data: Buffer) =>
    call('POST', '/admin/upload', { headers: { ...session, 'x-filename': encodeURIComponent(name) }, body: data });
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');

  const good = await upload('Mi Fotó (1).PNG', png);
  assert.equal(good.status, 200);
  assert.match(good.body.url, /^https:\/\/bucket\.baronette\.es\/uploads\/\d{4}-\d{2}\/mi-foto-1-[0-9a-f]{6}\.png$/);
  assert.deepEqual(await readFile(path.join(portfolio, 'bucket', new URL(good.body.url).pathname)), png);
  assert.equal((await upload('logo.svg', Buffer.from('<?xml version="1.0"?><!-- x --><svg><path d="M0"/></svg>'))).status, 200);

  assert.equal((await upload('falsa.png', Buffer.from('<html><script>alert(1)</script>'))).status, 400);
  assert.equal((await upload('nota.html', Buffer.from('<html>'))).status, 400);
  for (const svg of [
    '<svg><script>alert(1)</script></svg>',
    '<svg xmlns:s="http://www.w3.org/2000/svg"><s:script>alert(1)</s:script></svg>',
    '<svg onload="alert(1)"/>',
    '<svg><a href="java&#x73;cript:alert(1)"/></svg>',
    '<svg><foreignObject/></svg>',
    '<html><svg/></html>',
  ]) {
    assert.equal((await upload('mala.svg', Buffer.from(svg))).status, 400, svg);
  }
  const big = await upload('grande.png', Buffer.concat([png, Buffer.alloc(10 * 1024 * 1024)]));
  assert.deepEqual([big.status, big.body], [400, { error: 'La imagen supera los 10 MB' }]);
});
