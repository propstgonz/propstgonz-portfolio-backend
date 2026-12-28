import { mkdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import express, { type Router } from 'express';
import type { Db } from 'mongodb';
import { aiSettings, collections, type Post, type Project } from './db.ts';
import { usageReport } from './gemini.ts';
import { markdownPath, newestFirst, projectMarkdown, toMarkdown, writeMarkdown } from './posts.ts';
import { listReports, readReport } from './report.ts';
import { Invalid, schema, validateItem, validateSection } from './schema.ts';
import { uploadImage } from './upload.ts';

// A project or a post as stored: _id is the slug
type Item = { _id: string; draft: boolean; [field: string]: unknown };

const KINDS = [
  { name: 'projects', folder: 'projects', toText: (item: Item) => projectMarkdown(item as unknown as Project) },
  { name: 'posts', folder: 'blog', toText: (item: Item) => toMarkdown(item as unknown as Post) },
] as const;

const COPY_WARNING = 'Guardado en la base, pero no se pudo actualizar la copia .md. Mira el log del backend.';

// A name that never repeats: deleted content is never written over
const trashName = (folder: string, slug: string) => `${folder}-${slug}-${new Date().toISOString().replace(/[:.]/g, '-')}`;

// Everything under /admin: the session is already checked
export function adminRouter(db: Db, portfolioDir: string, bucketUrl: string, messages: Router) {
  const { sessions, content, projects } = collections(db);
  const router = express.Router();
  router.post('/upload', uploadImage(portfolioDir, bucketUrl));
  router.use(express.json({ limit: '1mb' }));
  router.use('/messages', messages);

  router.get('/me', (_req, res) => {
    res.json({ user: res.locals.session.user });
  });

  router.post('/logout', async (_req, res) => {
    await sessions.deleteOne({ _id: res.locals.session._id });
    res.status(204).end();
  });

  router.get('/ai-usage', async (_req, res) => {
    res.json(await usageReport(db));
  });

  router.get('/reports', async (_req, res) => {
    res.json(await listReports(db));
  });

  router.get('/reports/:id', async (req, res) => {
    const report = await readReport(db, req.params.id);
    if (report) res.json(report);
    else res.status(404).json({ error: 'De esa semana solo quedan los totales.' });
  });

  router.get('/schema', (_req, res) => {
    res.json(schema);
  });

  router.get('/content', async (_req, res) => {
    const sections = await content.find().toArray();
    res.json({ ...Object.fromEntries(sections.map(({ _id, value }) => [_id, value])), ai: await aiSettings(db) });
  });

  router.put('/content/:section', async (req, res) => {
    const { section } = req.params;
    if (!Object.hasOwn(schema, section) || KINDS.some((kind) => kind.name === section)) {
      res.status(404).json({ error: 'Esa sección no existe' });
      return;
    }
    const value = validateSection(section, req.body?.value);
    await content.updateOne({ _id: section }, { $set: { value } }, { upsert: true });
    res.json({ ok: true });
  });

  router.put('/projects-order', async (req, res) => {
    const slugs: unknown = req.body?.slugs;
    const current = await projects.find().toArray();
    const same =
      Array.isArray(slugs) &&
      slugs.length === current.length &&
      current.every((project) => slugs.includes(project._id));
    if (!same) throw new Invalid('El orden tiene que incluir exactamente los proyectos que hay, una vez cada uno');
    for (const [order, slug] of (slugs as string[]).entries()) await projects.updateOne({ _id: slug }, { $set: { order } });
    res.json({ ok: true });
  });

  for (const { name, folder, toText } of KINDS) {
    const items = db.collection<Item>(name);
    const asJson = ({ _id, order, ...fields }: Item) => ({ slug: _id, ...fields });

    // slug: the one in the URL, when saving an existing item (it cannot change)
    function fromBody(body: unknown, slug?: string): Item {
      const given = body as Record<string, unknown> | undefined;
      if (slug !== undefined && given?.slug !== undefined && given.slug !== slug) {
        throw new Invalid('El identificador no se puede cambiar: los enlaces dejarían de funcionar');
      }
      const { slug: _id, ...fields } = validateItem(name, slug === undefined ? given : { ...given, slug });
      return { ...fields, _id: _id as string, draft: fields.draft === true };
    }

    // The database is already saved: a problem with the copy is only a warning
    async function saveCopy(item: Item) {
      try {
        const file = markdownPath(portfolioDir, folder, item._id);
        // A project without documentation has no copy
        if (name === 'posts' || item.doc) await writeMarkdown(file, toText(item));
        else await moveToTrash(file, trashName(folder, item._id));
        return { ok: true };
      } catch (err) {
        console.error(`[admin] copy of ${name}/${item._id}`, err);
        return { ok: true, warning: COPY_WARNING };
      }
    }

    // The old copy still holds the documentation just removed: keep it
    async function moveToTrash(file: string, trash: string) {
      const to = markdownPath(portfolioDir, 'papelera', trash);
      await mkdir(path.dirname(to), { recursive: true });
      await rename(file, to).catch((err) => {
        if (err.code !== 'ENOENT') throw err;
      });
    }

    router.get(`/${name}`, async (_req, res) => {
      const list = await items.find().sort({ order: 1 }).toArray();
      if (name === 'posts') list.sort((a, b) => newestFirst(a as unknown as Post, b as unknown as Post));
      res.json(list.map(asJson));
    });

    router.post(`/${name}`, async (req, res) => {
      const item = fromBody(req.body);
      // A new project goes last
      if (name === 'projects') {
        const last = await items.find().sort({ order: -1 }).limit(1).next();
        item.order = Number(last?.order ?? -1) + 1;
      }
      try {
        await items.insertOne(item);
      } catch (err) {
        if ((err as { code?: number }).code !== 11000) throw err;
        res.status(409).json({ error: `Ya hay una entrada con el identificador «${item._id}»` });
        return;
      }
      res.json(await saveCopy(item));
    });

    router.put(`/${name}/:slug`, async (req, res) => {
      const { slug } = req.params;
      const old = await items.findOne({ _id: slug });
      if (!old) {
        res.status(404).json({ error: 'No existe' });
        return;
      }
      const item = { ...fromBody(req.body, slug), order: old.order };
      await items.replaceOne({ _id: slug }, item);
      res.json(await saveCopy(item));
    });

    router.delete(`/${name}/:slug`, async (req, res) => {
      const item = await items.findOne({ _id: req.params.slug });
      if (!item) {
        res.status(404).json({ error: 'No existe' });
        return;
      }
      // Written to the trash first: without that copy nothing is deleted
      try {
        await writeMarkdown(markdownPath(portfolioDir, 'papelera', trashName(folder, item._id)), toText(item));
      } catch (err) {
        console.error(`[admin] trash for ${name}/${item._id}`, err);
        res.status(500).json({ error: 'No se ha borrado: no se pudo guardar la copia en la papelera' });
        return;
      }
      await items.deleteOne({ _id: item._id });
      try {
        await rm(markdownPath(portfolioDir, folder, item._id), { force: true });
        res.json({ ok: true });
      } catch (err) {
        console.error(`[admin] copy of ${name}/${item._id}`, err);
        res.json({ ok: true, warning: 'Borrado, pero no se pudo quitar su copia .md. Mira el log del backend.' });
      }
    });
  }

  return router;
}
