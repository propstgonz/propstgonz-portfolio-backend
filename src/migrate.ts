import { createHash } from 'node:crypto';
import { access, copyFile, mkdir, readdir, readFile, rename } from 'node:fs/promises';
import { BlockList, isIP } from 'node:net';
import path from 'node:path';
import type { Db } from 'mongodb';
import { collections } from './db.ts';
import { markdownPath, parseFrontmatter, projectMarkdown, SLUG, slugFromUrl, writeMarkdown, writeMarkdownCopy } from './posts.ts';
import { weekBefore } from './report.ts';
import { cleanPath } from './visits.ts';

type Seed = {
  content: Record<string, unknown>;
  projects: { slug: string }[];
  posts: { drafts: string[]; moves: { from: string; to: string }[] };
};

const seed: Seed = JSON.parse(await readFile(new URL('../seed/content.json', import.meta.url), 'utf8'));

// Runs on every start. The content part runs once: settings.migration is written last,
// and every step can be repeated, so a run cut halfway is simply run again.
// The counter and the visit log are read on every start, while the old files are there.
export async function migrate(db: Db, dirs: { portfolioDir: string; legacyDir: string }): Promise<void> {
  const { content, projects, posts, settings } = collections(db);
  const done = await settings.findOne({ _id: 'migration' });
  // Read and checked before anything is written to Mongo
  const found = done ? [] : await readPosts(db, dirs.portfolioDir);
  const metrics = await readMetrics(dirs.legacyDir, !done);

  // Every start: picks up the clicks and visits of the old web between the two deploys
  const count = await readOldCounter(dirs.legacyDir, !done);
  if (count !== undefined) await settings.updateOne({ _id: 'clicks' }, { $max: { count } }, { upsert: true });
  if (metrics) await importVisits(db, metrics.log, Boolean(done));

  if (done) return;

  for (const [key, value] of Object.entries(seed.content)) {
    await content.updateOne({ _id: key }, { $setOnInsert: { value } }, { upsert: true });
  }
  for (const [order, { slug, ...fields }] of seed.projects.entries()) {
    await projects.updateOne({ _id: slug }, { $setOnInsert: { order, draft: false, ...fields } }, { upsert: true });
  }

  await importPosts(db, dirs.portfolioDir, found);
  for await (const post of posts.find()) await writeMarkdownCopy(dirs.portfolioDir, post);
  // A project without documentation has no copy, as in the panel
  for await (const project of projects.find()) {
    if (!project.doc) continue;
    await writeMarkdown(markdownPath(dirs.portfolioDir, 'projects', project._id), projectMarkdown(project));
  }
  if (metrics) await importTotals(db, metrics);

  await settings.insertOne({ _id: 'migration', at: new Date() });
  console.log('Migration done');
}

// Missing or broken is fatal only while the migration is pending
async function readOldCounter(legacyDir: string, required: boolean): Promise<number | undefined> {
  const file = path.join(legacyDir, 'counter.json');
  try {
    const { count } = JSON.parse(await readFile(file, 'utf8'));
    if (!Number.isSafeInteger(count) || count < 0) throw new Error('"count" is not a whole number');
    return count;
  } catch (err) {
    const { code, message } = err as NodeJS.ErrnoException;
    if (required) throw new Error(`Cannot read the old counter ${file}: ${message}`);
    if (code !== 'ENOENT') console.warn(`Ignoring the old counter ${file}: ${message}`);
  }
}

// Writes nothing: whatever is wrong with the old blog stops the migration here
async function readPosts(db: Db, portfolioDir: string) {
  const { blogposts } = collections(db);
  const bucket = path.join(portfolioDir, 'bucket');
  const postsDir = path.join(bucket, 'posts');
  const entries = await readdir(postsDir, { recursive: true }).catch((err) => {
    throw new Error(`Cannot read the posts folder ${postsDir}: ${err.message}`);
  });
  // Relative to the bucket, as in the URLs: posts/<folder>/<file>.md
  const files = entries
    .filter((entry) => entry.endsWith('.md'))
    .map((entry) => `posts/${entry.split(path.sep).join('/')}`)
    .sort();

  const published = new Set(
    (await blogposts.find().toArray()).map(({ url }) =>
      decodeURIComponent(new URL(url, 'http://bucket').pathname).slice(1),
    ),
  );
  // Never empty in production: most likely DATABASE_URL points to the wrong database
  if (!published.size) throw new Error(`The blogposts collection of "${db.databaseName}" is empty: check DATABASE_URL`);
  const missing = [...published].filter((file) => !files.includes(file));
  if (missing.length) throw new Error(`blogposts lists files that are not in ${bucket}: ${missing.join(', ')}`);

  const found = [];
  const slugs = new Set<string>();
  for (const file of files) {
    // The BOM is dropped, as fetch() does in the web today
    const raw = (await readFile(path.join(bucket, file), 'utf8')).replace(/^\uFEFF/, '');
    const { data, body } = parseFrontmatter(raw);
    const { title } = data;
    if (!title) {
      if (published.has(file)) throw new Error(`${file} is listed in blogposts but has no title in its frontmatter`);
      console.log(`Skipped ${file}: no title in its frontmatter`);
      continue;
    }

    const slug = slugFromUrl(file);
    // It names the .md copy: found out later, the migration would be left halfway
    if (!SLUG.test(slug)) throw new Error(`Rename ${file}: only letters, numbers, - and _ are allowed in its name`);
    if (slugs.has(slug)) throw new Error(`Two posts are called "${slug}": rename one of the files`);
    slugs.add(slug);

    const draft = !published.has(file) || seed.posts.drafts.includes(slug);
    found.push({ ...data, title, slug, body, draft });
  }
  return found;
}

async function importPosts(db: Db, portfolioDir: string, found: Awaited<ReturnType<typeof readPosts>>): Promise<void> {
  const { posts } = collections(db);
  const bucket = path.join(portfolioDir, 'bucket');
  const { moves } = seed.posts;
  for (const { from, to } of moves) await copyOnce(path.join(bucket, from), path.join(bucket, to));
  const relink = (text: string) => moves.reduce((result, { from, to }) => result.replaceAll(from, to), text);

  for (const { slug, title, pubDate, author, description, image, body, draft } of found) {
    await posts.updateOne(
      { _id: slug },
      {
        $setOnInsert: {
          title,
          pubDate,
          author,
          description,
          image: image && { ...image, url: relink(image.url) },
          body: relink(body),
          draft,
        },
      },
      { upsert: true },
    );
    console.log(`Post ${slug}: ${draft ? 'draft' : 'published'}`);
  }
}

// Copies (the original stays) without overwriting, and never leaves half a file
async function copyOnce(from: string, to: string): Promise<void> {
  if (await access(to).then(() => true, () => false)) return;
  await mkdir(path.dirname(to), { recursive: true });
  await copyFile(from, `${to}.tmp`);
  await rename(`${to}.tmp`, to);
}

// The old web did not tell the home network apart. A trimmed IP is not an address: not private
const privateNets = new BlockList();
privateNets.addSubnet('10.0.0.0', 8);
privateNets.addSubnet('172.16.0.0', 12);
privateNets.addSubnet('192.168.0.0', 16);
privateNets.addSubnet('127.0.0.0', 8);
privateNets.addSubnet('fc00::', 7, 'ipv6');
privateNets.addAddress('::1', 'ipv6');
const isPrivate = (ip: string) => privateNets.check(ip, isIP(ip) === 6 ? 'ipv6' : 'ipv4');

// metrics.json of the old web (src/lib/metrics.ts). It only tracked who had accepted the banner
type OldVisit = { timestamp: string; ip: string; path: string; referrer: string; browser: string; os: string; session: string };
type OldMetrics = {
  log: OldVisit[];
  perIp: Record<string, { count: number; firstSeen?: string; lastSeen: string }>;
  lastReportAt: string;
  previous: { views: number; visitors: number } | null;
};

// Writes nothing. It may never have existed; if it is there, it has to be readable
// while the migration is pending, and afterwards a broken one is only a warning
async function readMetrics(legacyDir: string, required: boolean): Promise<OldMetrics | undefined> {
  const file = path.join(legacyDir, 'metrics.json');
  try {
    const data: OldMetrics = JSON.parse(await readFile(file, 'utf8'));
    const isDate = (value: unknown) => typeof value === 'string' && !Number.isNaN(Date.parse(value));
    const ok =
      Array.isArray(data.log) &&
      data.log.every((entry) => isDate(entry.timestamp) && typeof entry.ip === 'string') &&
      Object.values(data.perIp).every((stats) => Number.isInteger(stats.count) && isDate(stats.lastSeen)) &&
      (!data.previous || isDate(data.lastReportAt));
    if (!ok) throw new Error('it does not have the expected format');
    return data;
  } catch (err) {
    const { code, message } = err as NodeJS.ErrnoException;
    if (code === 'ENOENT') {
      if (required) console.warn(`No old visit history to import: ${file} does not exist`);
      return;
    }
    if (required) throw new Error(`Cannot read the old visit history ${file}: ${message}`);
    console.warn(`Ignoring the old visit history ${file}: ${message}`);
  }
}

// countVisitors: after the migration, a new visit also counts for its IP
async function importVisits(db: Db, log: OldVisit[], countVisitors: boolean): Promise<void> {
  const { visits, visitors } = collections(db);
  // Older ones are dropped by the TTL index: importing them again would count them twice
  const yearAgo = Date.now() - 365 * 24 * 60 * 60 * 1000;
  const recent = log.filter(({ timestamp }) => Date.parse(timestamp) > yearAgo);
  const newVisits = recent.map(({ timestamp, ip, path: page, referrer, browser, os, session }) => {
    // Same entry, same _id: running this again adds nothing
    const _id = createHash('sha256').update([timestamp, ip, page, session].join('\n')).digest('hex');
    const doc = {
      at: new Date(timestamp),
      ip,
      path: cleanPath(page),
      kind: isPrivate(ip) ? ('lan' as const) : ('human' as const),
      referrer: referrer && referrer !== 'internal' ? referrer : undefined,
      browser: browser || undefined,
      os: os || undefined,
      session: session || undefined,
    };
    return { updateOne: { filter: { _id }, update: { $setOnInsert: doc }, upsert: true } };
  });
  if (!newVisits.length) return;
  const { upsertedCount, upsertedIds } = await visits.bulkWrite(newVisits);
  if (upsertedCount) console.log(`Imported ${upsertedCount} visits from the old web`);
  if (!countVisitors) return; // during the migration the totals come from perIp

  // Only the ones just inserted
  for (const index of Object.keys(upsertedIds)) {
    const { ip, at, kind } = newVisits[Number(index)].updateOne.update.$setOnInsert;
    if (kind !== 'human') continue;
    // As in recordVisit; an old visit can also move firstSeen back
    await visitors.updateOne(
      { _id: ip },
      { $inc: { count: 1 }, $max: { lastSeen: at }, $setOnInsert: { firstSeen: at } },
      { upsert: true },
    );
    await visitors.updateOne({ _id: ip, firstSeen: { $gt: at } }, { $set: { firstSeen: at } });
  }
}

// Only during the migration: afterwards these numbers belong to the backend
async function importTotals(db: Db, { perIp, previous, lastReportAt }: OldMetrics): Promise<void> {
  const { visitors, weeks } = collections(db);

  // As in recordVisit, the home network is not a visitor
  const people = Object.entries(perIp).filter(([ip]) => !isPrivate(ip));
  for (const [ip, { count, firstSeen, lastSeen }] of people) {
    const doc = { count, firstSeen: firstSeen ? new Date(firstSeen) : undefined, lastSeen: new Date(lastSeen) };
    await visitors.updateOne({ _id: ip }, { $setOnInsert: doc }, { upsert: true });
  }
  // Totals of the last report the old web sent, to compare the first one with
  if (previous) {
    const sentAt = new Date(lastReportAt);
    const { views, visitors: ips } = previous;
    const _id = await weekBefore(db, sentAt);
    await weeks.updateOne({ _id }, { $setOnInsert: { views, visitors: ips, sentAt } }, { upsert: true });
  }
  console.log(`Imported ${people.length} IPs from the old web`);
}
