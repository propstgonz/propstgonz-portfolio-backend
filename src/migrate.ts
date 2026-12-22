import { access, copyFile, mkdir, readdir, readFile, rename } from 'node:fs/promises';
import path from 'node:path';
import type { Db } from 'mongodb';
import { collections } from './db.ts';
import { parseFrontmatter, slugFromUrl, writeMarkdownCopy } from './posts.ts';

type Seed = {
  content: Record<string, unknown>;
  projects: { slug: string }[];
  posts: { drafts: string[]; moves: { from: string; to: string }[] };
};

const seed: Seed = JSON.parse(await readFile(new URL('../seed/content.json', import.meta.url), 'utf8'));

// Runs on every start. The content part runs once: settings.migration is written last,
// and every step can be repeated, so a run cut halfway is simply run again.
export async function migrate(db: Db, dirs: { portfolioDir: string; legacyDir: string }): Promise<void> {
  const { content, projects, posts, settings } = collections(db);
  const done = await settings.findOne({ _id: 'migration' });
  // Read and checked before anything is written to Mongo
  const found = done ? [] : await readPosts(db, dirs.portfolioDir);

  // Every start: picks up the clicks made on the old web between the two deploys
  const count = await readOldCounter(dirs.legacyDir, !done);
  if (count !== undefined) await settings.updateOne({ _id: 'clicks' }, { $max: { count } }, { upsert: true });

  if (done) return;

  for (const [key, value] of Object.entries(seed.content)) {
    await content.updateOne({ _id: key }, { $setOnInsert: { value } }, { upsert: true });
  }
  for (const [order, { slug, ...fields }] of seed.projects.entries()) {
    await projects.updateOne({ _id: slug }, { $setOnInsert: { order, draft: false, ...fields } }, { upsert: true });
  }

  await importPosts(db, dirs.portfolioDir, found);
  for await (const post of posts.find()) await writeMarkdownCopy(dirs.portfolioDir, post);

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
