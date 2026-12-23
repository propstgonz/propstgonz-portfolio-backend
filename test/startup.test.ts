// The server must refuse to start when it cannot write. No database needed: it stops before.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

test('a folder that cannot be written stops the start and says how to fix it', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'portfolio-'));
  const file = path.join(root, 'not-a-folder');
  await writeFile(file, '');
  const env = { ...process.env, API_KEY: 'key', DATABASE_URL: 'mongodb://localhost:1/test' };
  for (const [PORTFOLIO_DIR, MESSAGES_DIR, onServer] of [
    [file, root, '/home/propstgonz/portfolio'],
    [root, file, '/media/raid/database/portfolio-messages'],
  ]) {
    const run = spawnSync(process.execPath, ['src/index.ts'], {
      env: { ...env, PORTFOLIO_DIR, MESSAGES_DIR },
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.equal(run.status, 1);
    assert.ok(run.stderr.includes(`cannot write in ${file}`), run.stderr);
    assert.ok(run.stderr.includes(`sudo chown -R 1000:1000 ${onServer}`), run.stderr);
  }
  await rm(root, { recursive: true, force: true });
});
