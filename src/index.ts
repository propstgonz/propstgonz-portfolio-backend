import { timingSafeEqual } from 'node:crypto';
import { mkdtemp, rmdir } from 'node:fs/promises';
import path from 'node:path';
import express, { type ErrorRequestHandler } from 'express';
import { adminRouter } from './admin.ts';
import { login, requireSession } from './auth.ts';
import { createChat } from './chat.ts';
import { createInbox } from './contact.ts';
import { aiSettings, collections, createClient, createIndexes, type Project } from './db.ts';
import { ready } from './gemini.ts';
import { migrate } from './migrate.ts';
import { describe, newestFirst } from './posts.ts';
import { scheduleReports } from './report.ts';
import { Invalid } from './schema.ts';
import { createTranslator } from './translate.ts';
import { completeVisit, visit } from './visits.ts';

const { API_KEY, DATABASE_URL, PORT = '3000' } = process.env;
const { PORTFOLIO_DIR = '/portfolio', LEGACY_DIR = '/legacy' } = process.env;
// Public address of the bucket folder, for the URL of uploaded images
const BUCKET_URL = process.env.BUCKET_URL || 'https://bucket.baronette.es';
// Contact form: where attachments are kept, how much they can take and the link in the notice
const { MESSAGES_DIR = '/messages' } = process.env;
const MESSAGES_MAX_BYTES = Number(process.env.MESSAGES_MAX_GB || 30) * 1024 ** 3;
const SITE_URL = process.env.SITE_URL || 'https://propstgonz.baronette.es';

if (!API_KEY || !DATABASE_URL) {
  const missing = Object.entries({ API_KEY, DATABASE_URL }).filter(([, value]) => !value);
  console.error(`Missing environment variable: ${missing.map(([name]) => name).join(', ')}`);
  process.exit(1);
}

// A folder with the wrong owner stops the deploy, with the fix in the log.
// Each one with the folder of the server that docker-compose.yml mounts on it
for (const [dir, onServer] of [
  [PORTFOLIO_DIR, '/home/propstgonz/portfolio'],
  [MESSAGES_DIR, '/media/raid/database/portfolio-messages'],
]) {
  try {
    await rmdir(await mkdtemp(path.join(dir, '.write-test-')));
  } catch (err) {
    const { code } = err as NodeJS.ErrnoException;
    console.error(`Startup failed: cannot write in ${dir} (${code}). On the server: sudo chown -R 1000:1000 ${onServer}`);
    process.exit(1);
  }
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

const inbox = createInbox(db, { dir: MESSAGES_DIR, maxBytes: MESSAGES_MAX_BYTES, siteUrl: SITE_URL });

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
  const sections = await content.find({ _id: { $ne: 'ai' } }).toArray();
  const { translateOff, chatOff, languages } = await aiSettings(db);
  const features = { translate: ready() && !translateOff, chat: ready() && !chatOff, languages };
  res.json({ ...Object.fromEntries(sections.map(({ _id, value }) => [_id, visible(value)])), features });
});

// Empty fields are not stored, but the web expects both url and alt
const withAlt = (image?: { url: string; alt: string }) => image && { url: image.url ?? '', alt: image.alt ?? '' };
// The list leaves the full documentation out: it is only sent one project at a time
const card = ({ _id, order, draft, doc, cover, ...fields }: Project) => ({
  slug: _id,
  ...fields,
  cover: withAlt(cover as Parameters<typeof withAlt>[0]),
  hasDoc: Boolean(doc),
});

app.get('/projects', async (_req, res) => {
  const list = await projects.find({ draft: { $ne: true } }).sort({ order: 1 }).toArray();
  res.json(list.map(card));
});

app.get('/projects/:slug', async (req, res) => {
  const project = await projects.findOne({ _id: req.params.slug, draft: { $ne: true } });
  if (!project) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  res.json({ ...card(project), doc: project.doc });
});

app.get('/posts', async (_req, res) => {
  const list = await posts.find({ draft: { $ne: true } }).toArray();
  res.json(
    list.sort(newestFirst).map((post) => ({
      slug: post._id,
      title: post.title,
      description: describe(post),
      pubDate: post.pubDate,
      image: withAlt(post.image),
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
  res.json({ slug: _id, title, pubDate, author, description: describe(post), image: withAlt(image), body });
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

app.post('/translate', express.json({ limit: '1mb' }), createTranslator(db));
app.post('/chat', express.json({ limit: '256kb' }), createChat(db));
app.post('/contact', inbox.open);
app.put('/contact/:id/file', inbox.chunk);
app.post('/login', express.json(), login(db));
app.post('/visits', express.json(), visit(db));
app.post('/visits/consent', express.json(), visit(db, completeVisit));
app.use('/admin', requireSession(db), adminRouter(db, PORTFOLIO_DIR, BUCKET_URL, inbox.admin));

app.use((_req, res) => {
  res.status(404).json({ error: 'Not found' });
});

// The detail goes to the log, never to the client
const onError: ErrorRequestHandler = (err, req, res, _next) => {
  if (err instanceof Invalid) {
    res.status(400).json({ error: err.message });
    return;
  }
  // A body too large or unreadable
  if (/^\/(chat|translate)\b/.test(req.originalUrl) && err.status < 500) {
    res.status(400).json({ error: 'invalid' });
    return;
  }
  if (err.type === 'entity.too.large') {
    const admin = req.originalUrl === '/admin/upload' ? 'La imagen supera los 10 MB' : 'El contenido es demasiado grande';
    const form = req.method === 'PUT' ? 'Invalid chunk' : 'Missing or invalid fields';
    res.status(400).json({ error: req.originalUrl.startsWith('/admin') ? admin : form });
    return;
  }
  const status = err.status >= 400 && err.status < 500 ? err.status : 500;
  // A bad request is never printed whole: the error carries the body, passwords included
  if (status === 500) console.error(`[${req.method} ${req.path}]`, err);
  else console.error(`[${req.method} ${req.path}] ${status} ${err.type ?? err.code ?? err.name}`);
  const failed = req.originalUrl.startsWith('/contact') ? 'Failed to send' : 'Internal error';
  res.status(status).json({ error: status === 500 ? failed : 'Bad request' });
};
app.use(onError);

const server = app.listen(Number(PORT), (err) => {
  if (err) {
    console.error('Startup failed:', err);
    process.exit(1);
  }
  console.log(`Listening on port ${PORT}`);
  scheduleReports(db);
  inbox.scheduleCleanup();
});

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.once(signal, () => server.close(() => client.close()));
}
