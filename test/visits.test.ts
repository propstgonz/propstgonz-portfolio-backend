// Needs the local test Mongo.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';
import { collections, createIndexes } from '../src/db.ts';
import { migrate } from '../src/migrate.ts';
import { completeVisit, recordVisit } from '../src/visits.ts';
import { testDatabase } from './helpers.ts';

const { client, db } = testDatabase('visits');
const { visits, visitors, settings, blogposts } = collections(db);
const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';

beforeEach(async () => {
  await db.dropDatabase();
  await createIndexes(db);
});

after(async () => {
  await db.dropDatabase();
  await client.close();
});

const visit = {
  ip: '203.0.113.7',
  path: '/blog?secret=1',
  lan: false,
  consent: false,
  userAgent: CHROME,
  referrer: 'https://www.google.com/search?q=x',
  session: 'abc-123',
};
const stored = () => visits.find({}, { projection: { _id: 0, at: 0 } }).toArray();

test('without consent only IP, date, page and kind are stored', async () => {
  await recordVisit(db, visit);
  assert.deepEqual(await stored(), [{ ip: visit.ip, path: '/blog', kind: 'human' }]);
  assert.deepEqual(Object.keys((await visitors.findOne())!).sort(), ['_id', 'count', 'firstSeen', 'lastSeen']);
});

test('with consent: referrer host, browser, system and session, never the user agent', async () => {
  await recordVisit(db, { ...visit, consent: true });
  await recordVisit(db, { ...visit, consent: true, referrer: 'https://propstgonz.baronette.es/blog' });
  const [first, internal] = await stored();
  const base = { ip: visit.ip, path: '/blog', kind: 'human', browser: 'Chrome', os: 'Windows', session: 'abc-123' };
  assert.deepEqual(first, { ...base, referrer: 'google.com' });
  assert.deepEqual(internal, base);
  assert.equal((await visitors.findOne())?.count, 2);
});

test('bots and LAN are told apart and do not count as visitors; a bad IP is refused', async () => {
  for (const userAgent of ['', 'Googlebot/2.1', 'curl/8.5.0', 'python-requests/2.32', 'HeadlessChrome/130']) {
    await recordVisit(db, { ...visit, userAgent });
  }
  await recordVisit(db, { ...visit, ip: '192.168.1.5', lan: true, userAgent: 'curl/8.5.0' });
  assert.deepEqual((await stored()).map((v) => v.kind), ['bot', 'bot', 'bot', 'bot', 'bot', 'lan']);
  assert.equal(await visitors.countDocuments(), 0);
  assert.equal(await recordVisit(db, { ...visit, ip: 'unknown' }), false);
  assert.equal(await recordVisit(db, { ...visit, ip: '2001:db8::1' }), true);
});

test('accepting later fills in the visit of that page view, and no other', async () => {
  const now = new Date();
  const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000);
  const [a, b, old, bot] = Array.from({ length: 4 }, () => randomUUID());
  // A opens a page; B, behind the same IP, opens it too and declines
  await recordVisit(db, { ...visit, id: a }, ago(10));
  await recordVisit(db, { ...visit, id: b }, ago(5));
  await recordVisit(db, { ...visit, id: old }, ago(90));
  await recordVisit(db, { ...visit, id: bot, userAgent: 'curl/8' }, ago(1));
  const accept = (id: string, ip = visit.ip) =>
    completeVisit(db, { visit: id, ip, userAgent: CHROME, referrer: visit.referrer, session: visit.session }, now);
  const all = () => visits.find({}, { sort: { at: 1 } }).toArray();
  const before = await all();

  for (const [id, ip] of [[a, '198.51.100.9'], [old], [bot], ['nothing'], [undefined as unknown as string]]) {
    assert.equal(await accept(id, ip), true);
  }
  assert.deepEqual(await all(), before);
  assert.equal(await accept(a, 'unknown'), false);

  await accept(a);
  const filled = { _id: a, at: ago(10), ip: visit.ip, path: '/blog', kind: 'human', browser: 'Chrome', os: 'Windows', referrer: 'google.com', session: 'abc-123' };
  const after = await all();
  assert.deepEqual(after, before.map((v) => (v._id === a ? filled : v)));

  await completeVisit(db, { visit: a, ip: visit.ip, userAgent: 'Firefox/1', referrer: 'https://x.test/' }, now);
  assert.deepEqual(await all(), after);
  assert.equal((await visitors.findOne())?.count, 3);
});

test('only a UUID names a visit', async () => {
  await recordVisit(db, { ...visit, id: 'not-a-uuid' });
  assert.equal(typeof (await visits.findOne())!._id, 'object'); // the one Mongo gives
});

test('old metrics.json: imported once, never modified, broken is an error', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'portfolio-'));
  const dirs = { portfolioDir: path.join(root, 'portfolio'), legacyDir: path.join(root, 'legacy') };
  await mkdir(path.join(dirs.portfolioDir, 'bucket/posts/1488'), { recursive: true });
  await mkdir(dirs.legacyDir);
  await writeFile(path.join(dirs.portfolioDir, 'bucket/posts/uno.md'), '---\ntitle: Uno\n---\n');
  await writeFile(path.join(dirs.portfolioDir, 'bucket/posts/1488/mmm.png'), 'png');
  await writeFile(path.join(dirs.legacyDir, 'counter.json'), '{"count":1}');
  await blogposts.insertOne({ url: '/posts/uno.md' });
  const file = path.join(dirs.legacyDir, 'metrics.json');

  await writeFile(file, '{"log":');
  await assert.rejects(migrate(db, dirs), /visit history/);
  assert.equal(await settings.countDocuments(), 0);

  const now = new Date().toISOString();
  const entry = { ip: '203.0.113.7', session: 's', path: '/', referrer: 'internal', browser: 'Firefox', os: 'Linux', timestamp: now };
  const old = JSON.stringify({
    log: [entry, { ...entry, referrer: 'github.com', path: '/blog' }],
    perIp: { '203.0.113.7': { count: 9, firstSeen: now, lastSeen: now }, '2001:db8::1': { count: 2, lastSeen: now } },
    lastReportAt: now,
    previous: { views: 30, visitors: 4 },
  });
  await writeFile(file, old);
  await migrate(db, dirs);
  await settings.deleteOne({ _id: 'migration' });
  await migrate(db, dirs);

  assert.equal(await visits.countDocuments(), 2);
  const first = await visits.findOne({ path: '/' }, { projection: { _id: 0 } });
  assert.deepEqual(first, { at: new Date(now), ip: entry.ip, path: '/', kind: 'human', browser: 'Firefox', os: 'Linux', session: 's' });
  assert.equal((await visitors.findOne({ _id: entry.ip }))?.count, 9);
  assert.deepEqual(await visitors.findOne({ _id: '2001:db8::1' }), { _id: '2001:db8::1', count: 2, lastSeen: new Date(now) });
  assert.equal(await readFile(file, 'utf8'), old);
  const [week] = await collections(db).weeks.find().toArray();
  assert.deepEqual([week.views, week.visitors], [30, 4]);
  const weekAgo = Date.parse(now) - 7 * 24 * 60 * 60 * 1000;
  assert.ok(Date.parse(week._id) <= weekAgo && weekAgo - Date.parse(week._id) < 8 * 24 * 60 * 60 * 1000);
  await rm(root, { recursive: true, force: true });
});
