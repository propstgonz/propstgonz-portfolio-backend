import { timingSafeEqual } from 'node:crypto';
import express, { type ErrorRequestHandler } from 'express';
import { adminRouter } from './admin.ts';
import { login, requireSession } from './auth.ts';
import { contact } from './contact.ts';
import { collections, createClient, createIndexes } from './db.ts';
import { migrate } from './migrate.ts';
import { describe, newestFirst } from './posts.ts';

const { API_KEY, DATABASE_URL, PORT = '3000' } = process.env;
const { PORTFOLIO_DIR = '/portfolio', LEGACY_DIR = '/legacy' } = process.env;

if (!API_KEY || !DATABASE_URL) {
  const missing = Object.entries({ API_KEY, DATABASE_URL }).filter(([, value]) => !value);
  console.error(`Missing environment variable: ${missing.map(([name]) => name).join(', ')}`);
  process.exit(1);
}

const client = createClient(DATABASE_URL);
const db = client.db();
const { content, projects, posts, settings } = collections(db);

try {
  await client.connect();
  await createIndexes(db);
  await migrate(db, { portfolioDir: PORTFOLIO_DIR, legacyDir: LEGACY_DIR });
} catch (err) {
  console.error('Startup failed:', err);
  process.exit(1);
}

const app = express();
app.disable('x-powered-by');

app.get('/health', async (_req, res) => {
  try {
    await db.command({ ping: 1 });
    res.json({ ok: true });
  } catch (err) {
    console.error('[health]', err);
    res.status(503).json({ error: 'Database unavailable' });
  }
});

// Everything below needs the key shared with the web
const apiKey = Buffer.from(API_KEY);
app.use((req, res, next) => {
  const given = Buffer.from(req.get('x-api-key') ?? '');
  if (given.length === apiKey.length && timingSafeEqual(given, apiKey)) return next();
  res.status(401).json({ error: 'Unauthorized' });
});

// Drops every list entry marked hidden: true, at any depth
function visible(value: unknown): unknown {
  if (Array.isArray(value)) return value.filter((item) => !item?.hidden).map(visible);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, visible(item)]));
}

app.get('/content', async (_req, res) => {
  const sections = await content.find().toArray();
  res.json(Object.fromEntries(sections.map(({ _id, value }) => [_id, visible(value)])));
});

app.get('/projects', async (_req, res) => {
  const list = await projects.find({ draft: { $ne: true } }).sort({ order: 1 }).toArray();
  res.json(list.map(({ _id, order, draft, ...fields }) => ({ slug: _id, ...fields })));
});

app.get('/posts', async (_req, res) => {
  const list = await posts.find({ draft: { $ne: true } }).toArray();
  res.json(
    list.sort(newestFirst).map((post) => ({
      slug: post._id,
      title: post.title,
      description: describe(post),
      pubDate: post.pubDate,
      image: post.image,
    })),
  );
});

app.get('/posts/:slug', async (req, res) => {
  const post = await posts.findOne({ _id: req.params.slug, draft: { $ne: true } });
  if (!post) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  const { _id, title, pubDate, author, image, body } = post;
  res.json({ slug: _id, title, pubDate, author, description: describe(post), image, body });
});

app.get('/counter', async (_req, res) => {
  const clicks = await settings.findOne({ _id: 'clicks' });
  res.json({ count: clicks?.count ?? 0 });
});

app.post('/counter', async (_req, res) => {
  const clicks = await settings.findOneAndUpdate(
    { _id: 'clicks' },
    { $inc: { count: 1 } },
    { upsert: true, returnDocument: 'after' },
  );
  res.json({ count: clicks?.count });
});

app.post('/contact', contact);
app.post('/login', express.json(), login(db));
app.use('/admin', requireSession(db), adminRouter(db));

app.use((_req, res) => {
  res.status(404).json({ error: 'Not found' });
});

// The detail goes to the log, never to the client
const onError: ErrorRequestHandler = (err, req, res, _next) => {
  if (err.type === 'entity.too.large') {
    res.status(400).json({ error: 'Your file exceeds 25MB' });
    return;
  }
  console.error(`[${req.method} ${req.path}]`, err);
  const status = err.status >= 400 && err.status < 500 ? err.status : 500;
  res.status(status).json({ error: status === 500 ? 'Internal error' : 'Bad request' });
};
app.use(onError);

const server = app.listen(Number(PORT), (err) => {
  if (err) {
    console.error('Startup failed:', err);
    process.exit(1);
  }
  console.log(`Listening on port ${PORT}`);
});

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.once(signal, () => server.close(() => client.close()));
}
