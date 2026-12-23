// Needs the local test Mongo. It drops and rebuilds the database in TEST_DATABASE_URL.
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';
import { collections, createClient } from '../src/db.ts';
import { migrate } from '../src/migrate.ts';
import { parseFrontmatter, projectMarkdown } from '../src/posts.ts';

const url = process.env.TEST_DATABASE_URL ?? 'mongodb://prueba:prueba@localhost:27018/portfolio_test?authSource=admin';
const client = createClient(url);
const db = client.db();
assert.match(db.databaseName, /test/, 'the tests delete the database: its name must contain "test"');
const { content, projects, posts, settings, blogposts } = collections(db);

let root: string;
let dirs: { portfolioDir: string; legacyDir: string };

const file = (name: string) => path.join(root, name);
async function write(name: string, text: string) {
  await mkdir(path.dirname(file(name)), { recursive: true });
  await writeFile(file(name), text);
}
const md = (title: string, extra = '') => `---\ntitle: '${title}'\npubDate: 2025-12-01\n${extra}---\ntexto\n`;

beforeEach(async () => {
  if (root) await rm(root, { recursive: true, force: true });
  root = await mkdtemp(path.join(tmpdir(), 'portfolio-'));
  dirs = { portfolioDir: file('portfolio'), legacyDir: file('legacy') };

  const image = 'https://bucket.baronette.es/posts/1488/mmm.png';
  await write('legacy/counter.json', '{"count":344}');
  await write('portfolio/bucket/posts/1488/mmm.png', 'png');
  await write('portfolio/bucket/posts/1488/pensar.md', `${md('Pensar', `image:\n  url: "${image}"\n`)}<img src="${image}">\n`);
  await write('portfolio/bucket/posts/a/suelto.md', md('Suelto'));
  await write('portfolio/bucket/posts/putos-bares/putos-bares.md', md('Bares'));
  await write('portfolio/bucket/posts/plantilla.md', md(''));

  await db.dropDatabase();
  await blogposts.insertMany(
    ['1488/pensar.md', 'putos-bares/putos-bares.md'].map((p) => ({ url: `https://bucket.baronette.es/posts/${p}` })),
  );
});

after(async () => {
  await db.dropDatabase();
  await client.close();
  await rm(root, { recursive: true, force: true });
});

const totals = async () => [await content.countDocuments(), await projects.countDocuments(), await posts.countDocuments()];
const noMarker = async () => assert.equal(await settings.findOne({ _id: 'migration' }), null);
const nothingWritten = async () => {
  assert.deepEqual(await totals(), [0, 0, 0]);
  assert.equal(await settings.countDocuments(), 0); // no marker, no counter
};

test('normal run, and repeated without duplicating', async () => {
  const before = await blogposts.find().toArray();
  await migrate(db, dirs);
  await migrate(db, dirs);
  await settings.deleteOne({ _id: 'migration' }); // even the full run again
  await migrate(db, dirs);

  assert.deepEqual(await totals(), [8, 8, 3]);
  const drafts = await posts.find({ draft: true }).map((p) => p._id).toArray();
  assert.deepEqual(drafts.sort(), ['putos-bares', 'suelto']);

  const moved = 'https://bucket.baronette.es/posts/Pensamientos-que-surgen/mmm.png';
  const post = await posts.findOne({ _id: 'pensar' });
  assert.equal(post?.image?.url, moved);
  assert.ok(post?.body.includes(`src="${moved}"`));
  await access(file('portfolio/bucket/posts/Pensamientos-que-surgen/mmm.png'));
  await access(file('portfolio/bucket/posts/1488/mmm.png'));

  const copy = parseFrontmatter(await readFile(file('portfolio/blog/pensar.md'), 'utf8'));
  assert.equal(copy.data.title, 'Pensar');
  assert.equal(copy.body, post?.body);

  // One copy per project with documentation, written like the panel does
  const documented = await projects.find({ doc: { $exists: true } }).toArray();
  assert.ok(documented.length);
  const copies = await readdir(file('portfolio/projects'));
  assert.deepEqual(copies.sort(), documented.map((p) => `${p._id}.md`).sort());
  for (const project of documented) {
    const text = await readFile(file(`portfolio/projects/${project._id}.md`), 'utf8');
    assert.equal(text, projectMarkdown(project));
  }

  assert.equal((await settings.findOne({ _id: 'clicks' }))?.count, 344);
  assert.deepEqual(await blogposts.find().toArray(), before);
});

test('cut halfway and repeated', async () => {
  await write('portfolio/blog', 'a file where the folder goes'); // fails at the last step
  await assert.rejects(migrate(db, dirs));
  await noMarker();
  assert.deepEqual(await totals(), [8, 8, 3]);
  await content.updateOne({ _id: 'tags' }, { $set: { value: 'edited' } });

  await rm(file('portfolio/blog'));
  await migrate(db, dirs);
  assert.deepEqual(await totals(), [8, 8, 3]);
  assert.equal((await content.findOne({ _id: 'tags' }))?.value, 'edited'); // not overwritten
});

test('a file listed in blogposts is missing: error and no marker', async () => {
  await rm(file('portfolio/bucket/posts/1488/pensar.md'));
  await assert.rejects(migrate(db, dirs), /1488\/pensar\.md/);
  await nothingWritten();
});

test('blogposts is empty: error and nothing written', async () => {
  await blogposts.deleteMany({});
  await assert.rejects(migrate(db, dirs), /blogposts.*empty/);
  await nothingWritten();
});

test('a post listed in blogposts has no title: error and nothing written', async () => {
  await write('portfolio/bucket/posts/1488/pensar.md', md(''));
  await assert.rejects(migrate(db, dirs), /1488\/pensar\.md.*no title/);
  await nothingWritten();
});

test('no posts folder, or a broken or missing counter: error and no marker', async () => {
  await write('legacy/counter.json', '{"count":');
  await assert.rejects(migrate(db, dirs), /counter/);
  await rm(file('legacy/counter.json'));
  await assert.rejects(migrate(db, dirs), /counter/);
  await write('legacy/counter.json', '{"count":1}');
  await rm(file('portfolio/bucket'), { recursive: true });
  await assert.rejects(migrate(db, dirs), /posts folder/);
  await noMarker();
});

test('a post file name that cannot be a slug: error and nothing written', async () => {
  await write('portfolio/bucket/posts/a/mi post.md', md('Con espacio'));
  await assert.rejects(migrate(db, dirs), /posts\/a\/mi post\.md/);
  await nothingWritten();
});

test('after migrating, the old visit log is still imported; totals are not; broken is a warning', async (t) => {
  const { visits, visitors } = collections(db);
  const entry = (path: string) => ({ ip: '203.0.113.7', session: 's', path, timestamp: new Date().toISOString() });
  const metrics = (log: unknown[], count: number) =>
    write('legacy/metrics.json', JSON.stringify({ log, perIp: { '203.0.113.7': { count, lastSeen: new Date().toISOString() } } }));
  const first = entry('/');
  await metrics([first], 1);
  await migrate(db, dirs);

  // The old web wrote one more down before being replaced
  await metrics([first, entry('/blog')], 5);
  await visitors.deleteMany({});
  await migrate(db, dirs);
  await migrate(db, dirs);
  assert.equal(await visits.countDocuments(), 2);
  // Only the new one counts, once: not the 5 of perIp
  assert.equal((await visitors.findOne({ _id: '203.0.113.7' }))?.count, 1);

  const warn = t.mock.method(console, 'warn', () => {});
  await write('legacy/metrics.json', '{"log":');
  await migrate(db, dirs);
  assert.match(String(warn.mock.calls[0].arguments[0]), /Ignoring the old visit history/);
});

test('private IPs of the old web are imported as LAN and are not visitors', async () => {
  const { visits, visitors } = collections(db);
  const at = new Date().toISOString();
  const lan = ['192.168.1.1', '::ffff:10.0.0.2', '172.31.0.1', '127.0.0.1', '::1', 'fd12::1'];
  const people = ['203.0.113.7', '172.32.0.1', '2001:db8::1', '83.45.x.x']; // the last one, trimmed
  const all = [...lan, ...people];
  await write(
    'legacy/metrics.json',
    JSON.stringify({
      log: all.map((ip) => ({ ip, session: 's', path: '/', timestamp: at })),
      perIp: Object.fromEntries(all.map((ip) => [ip, { count: 1, lastSeen: at }])),
    }),
  );
  await migrate(db, dirs);
  const ips = async (kind: 'lan' | 'human') => (await visits.distinct('ip', { kind })).sort();
  assert.deepEqual(await ips('lan'), [...lan].sort());
  assert.deepEqual(await ips('human'), [...people].sort());
  assert.deepEqual((await visitors.distinct('_id')).sort(), [...people].sort());
});

test('visits imported on a later start count for their IP like new ones, only once', async () => {
  const { visits, visitors } = collections(db);
  const day = 24 * 60 * 60 * 1000;
  const ago = (days: number) => new Date(Date.now() - days * day);
  const entry = (ip: string, days: number) => ({ ip, session: 's', path: '/', timestamp: ago(days).toISOString() });
  await write('legacy/metrics.json', '{"log":[],"perIp":{}}');
  await migrate(db, dirs);
  await visitors.insertOne({ _id: '203.0.113.7', count: 4, firstSeen: ago(3), lastSeen: ago(1) });

  const log = [
    entry('203.0.113.7', 5), // older than what is known
    entry('203.0.113.8', 2),
    entry('203.0.113.8', 1),
    entry('192.168.1.1', 1),
    entry('203.0.113.9', 400), // already dropped by the TTL
  ];
  await write('legacy/metrics.json', JSON.stringify({ log, perIp: {} }));
  await migrate(db, dirs);
  await migrate(db, dirs);

  assert.equal(await visits.countDocuments(), 4);
  const seen = (await visitors.find().sort({ _id: 1 }).toArray()).map((v) => [v._id, v.count, v.firstSeen, v.lastSeen]);
  const at = (i: number) => new Date(log[i].timestamp);
  assert.deepEqual(seen.map((v) => v.slice(0, 2)), [['203.0.113.7', 5], ['203.0.113.8', 2]]);
  assert.deepEqual(seen[0][2], at(0));
  assert.deepEqual(seen[1].slice(2), [at(1), at(2)]);
});

test('after migrating: deleted projects stay deleted, the counter only goes up', async () => {
  await migrate(db, dirs);
  await projects.deleteOne({ _id: 'winpla' });
  await write('legacy/counter.json', '{"count":350}');
  await migrate(db, dirs);
  assert.equal(await projects.findOne({ _id: 'winpla' }), null);
  assert.equal((await settings.findOne({ _id: 'clicks' }))?.count, 350);

  await write('legacy/counter.json', '{"count":2}');
  await migrate(db, dirs);
  await rm(file('legacy/counter.json'));
  await migrate(db, dirs);
  assert.equal((await settings.findOne({ _id: 'clicks' }))?.count, 350);
});
