// For the tests that need the local test Mongo. Each file uses its own database.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { collections, createClient } from '../src/db.ts';

export function testDatabase(suffix: string) {
  const url = new URL(
    process.env.TEST_DATABASE_URL ?? 'mongodb://prueba:prueba@localhost:27018/portfolio_test?authSource=admin',
  );
  url.pathname += `_${suffix}`;
  const client = createClient(url.href);
  const db = client.db();
  assert.match(db.databaseName, /test/, 'the tests delete the database: its name must contain "test"');
  return { url: url.href, client, db };
}

// The real server (src/index.ts) on a free port, with temporary folders and an empty database
export async function startServer(database: ReturnType<typeof testDatabase>, env: Record<string, string> = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'portfolio-'));
  const dirs = { portfolio: path.join(root, 'portfolio'), legacy: path.join(root, 'legacy'), messages: path.join(root, 'messages') };
  // The least the migration needs
  await mkdir(path.join(dirs.portfolio, 'bucket/posts/1488'), { recursive: true });
  await writeFile(path.join(dirs.portfolio, 'bucket/posts/uno.md'), "---\ntitle: 'Uno'\n---\ntexto\n");
  await writeFile(path.join(dirs.portfolio, 'bucket/posts/1488/mmm.png'), 'png');
  await mkdir(dirs.legacy);
  await mkdir(dirs.messages);
  await writeFile(path.join(dirs.legacy, 'counter.json'), '{"count":1}');
  await database.db.dropDatabase();
  await collections(database.db).blogposts.insertOne({ url: 'https://bucket.baronette.es/posts/uno.md' });

  const probe = createServer().listen(0);
  await once(probe, 'listening');
  const { port } = probe.address() as AddressInfo;
  probe.close();
  const server = spawn(process.execPath, ['src/index.ts'], {
    env: {
      ...process.env,
      API_KEY: 'key',
      DATABASE_URL: database.url,
      PORT: String(port),
      PORTFOLIO_DIR: dirs.portfolio,
      LEGACY_DIR: dirs.legacy,
      MESSAGES_DIR: dirs.messages,
      METRICS_REPORT_TO: '',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  server.stderr.on('data', (chunk) => (log += chunk));
  for await (const chunk of server.stdout) if (String(chunk).includes('Listening')) break;
  server.stdout.resume();

  async function call(method: string, route: string, options: { body?: unknown; headers?: Record<string, string> } = {}) {
    const { body, headers } = options;
    const raw = body instanceof Buffer;
    const res = await fetch(`http://localhost:${port}${route}`, {
      method,
      headers: { 'x-api-key': 'key', ...(body && !raw ? { 'content-type': 'application/json' } : {}), ...headers },
      body: raw ? new Uint8Array(body) : body ? JSON.stringify(body) : undefined,
    });
    const data = Buffer.from(await res.arrayBuffer());
    const isJson = res.headers.get('content-type')?.startsWith('application/json');
    return { status: res.status, body: isJson ? JSON.parse(data.toString()) : data, headers: res.headers };
  }

  return { root, dirs, server, port, call, log: () => log };
}
