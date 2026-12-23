// For the tests that need the local test Mongo. Each file uses its own database.
import assert from 'node:assert/strict';
import { createClient } from '../src/db.ts';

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
