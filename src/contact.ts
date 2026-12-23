// The contact form. Messages and their attachments stay on the server and are read in the
// panel; the mail only says there is a new one. Attachments arrive in chunks (4 MB at most), so
// no request lasts long and no file is ever whole in memory.
import { randomBytes } from 'node:crypto';
import { appendFile, readdir, rm, stat, statfs, truncate, writeFile } from 'node:fs/promises';
import path from 'node:path';
import express, { type RequestHandler } from 'express';
import type { Db } from 'mongodb';
import nodemailer from 'nodemailer';
import { sha256 } from './auth.ts';
import { collections, type Message } from './db.ts';
import { ipKey, rateLimiter } from './limit.ts';

const MAX_FILE_BYTES = 3 * 1024 ** 3;
const MAX_CHUNK_BYTES = 4 * 1024 ** 2;
const KEEP_FREE_BYTES = 10 * 1024 ** 3; // never fill the disk
const STALE_MS = 2 * 60 * 60 * 1000; // an upload without news
const MAX_UPLOAD_MS = 24 * 60 * 60 * 1000; // an upload, however busy
const CLEANUP_MS = 60 * 60 * 1000;
const NO_ROOM = 'No room for attachments right now, send the message without the file';

const MAX_NAME = 100;
const MAX_EMAIL = 254;
const MAX_MESSAGE = 5000;

// The SMTP server from the environment. Also used by the weekly report
export const mailer = () =>
  nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT ?? 587),
    secure: process.env.SMTP_SECURE === 'true',
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
  });

// Room checks, chunk writes and deletes must not overlap: one at a time.
// ponytail: one lock for everything; one per message if uploads ever queue up
let queue: Promise<unknown> = Promise.resolve();
function locked<T>(task: () => Promise<T>): Promise<T> {
  const run = queue.then(task);
  queue = run.catch(() => {});
  return run;
}

function cleanField(value: unknown, max: number, multiline = false): string | null {
  if (typeof value !== 'string') return null;
  // Forms send line breaks as CRLF: count each one as a single character
  const trimmed = value.replace(/\r\n?/g, '\n').trim();
  if (!trimmed || trimmed.length > max) return null;
  // Name and email end up in mail headers: one line only
  if (!multiline && trimmed.includes('\n')) return null;
  return trimmed;
}

// Only shown and offered as the download name: the file on disk is called like the message.
// Without folders, control characters or the ones that reverse the reading order
const cleanFileName = (name: string) =>
  name.split(/[\\/]/).pop()!.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '').slice(0, 255) || 'file';

function readableSize(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB'];
  const power = Math.min(Math.floor(Math.log2(bytes || 1) / 10), 3);
  return `${(bytes / 1024 ** power).toLocaleString('es-ES', { maximumFractionDigits: 1 })} ${units[power]}`;
}

export type InboxOptions = {
  dir: string; // MESSAGES_DIR: one file per message, not served by anyone
  maxBytes: number; // all attachments together
  siteUrl: string;
};

export function createInbox(db: Db, { dir, maxBytes, siteUrl }: InboxOptions) {
  const { messages } = collections(db);
  const attempts = rateLimiter(3, 10 * 60 * 1000);
  // Unfinished upload of each visitor. Only in memory: the IP is never stored
  const halfUploads = new Map<string, string>();

  // Without the text of the message. It is already saved: a mail problem is only logged
  function notify({ name, email, file }: Message): void {
    const attachment = file ? `\nAdjunto: ${file.name} (${readableSize(file.size)})` : '';
    mailer()
      .sendMail({
        from: { name, address: process.env.SMTP_USER ?? '' },
        replyTo: { name, address: email },
        to: process.env.CONTACT_TO,
        subject: `[portfolio] Nuevo mensaje de ${name}`,
        text: `Tienes un mensaje nuevo en el panel.\n\nDe: ${name} <${email}>${attachment}\n\n${siteUrl}/panel#mensajes\n`,
      })
      .catch((err) => console.error('[contact] notice not sent', err));
  }

  // What the attachments really take: only what has arrived, not what was announced
  async function used(): Promise<number> {
    const sum = messages.aggregate<{ total: number }>([{ $group: { _id: null, total: { $sum: '$received' } } }]);
    return (await sum.next())?.total ?? 0;
  }

  // Written like this so that a limit that is not a number lets nothing in
  async function fits(bytes: number): Promise<boolean> {
    const { bavail, bsize } = await statfs(dir);
    return (await used()) + bytes <= maxBytes && bavail * bsize - bytes >= KEEP_FREE_BYTES;
  }

  // An unfinished upload and its file. A finished message is never touched
  async function dropUpload(id: string): Promise<void> {
    const { deletedCount } = await messages.deleteOne({ _id: id, complete: false });
    if (deletedCount) await rm(path.join(dir, id), { force: true });
  }

  // Before reading the body, so a blocked visitor cannot keep trying
  const rateLimit: RequestHandler = (req, res, next) => {
    // The web sends the visitor's IP: req.ip here would be the web container
    if (attempts.limited(req.get('x-client-ip') || 'unknown')) {
      res.status(429).json({ error: 'Too many messages, try again later' });
      return;
    }
    next();
  };

  const open: RequestHandler = async (req, res) => {
    const body = req.body ?? {};
    const name = cleanField(body.name, MAX_NAME);
    const email = cleanField(body.email, MAX_EMAIL);
    const message = cleanField(body.message, MAX_MESSAGE, true);
    const sent = body.file ?? undefined;
    const sentOk = sent === undefined || (typeof sent.name === 'string' && Number.isSafeInteger(sent.size) && sent.size >= 0);

    if (!name || !email || !message || !sentOk) {
      res.status(400).json({ error: 'Missing or invalid fields' });
      return;
    }

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      res.status(400).json({ error: 'Invalid email address' });
      return;
    }

    if (sent?.size > MAX_FILE_BYTES) {
      res.status(400).json({ error: 'Your file exceeds 3GB' });
      return;
    }

    // An empty file counts as no file
    const file = sent?.size ? { name: cleanFileName(sent.name), size: sent.size as number } : undefined;
    const id = randomBytes(16).toString('hex');
    const doc: Message = { _id: id, at: new Date(), name, email, message, read: false, complete: !file };

    if (!file) {
      await messages.insertOne(doc);
      notify(doc);
      res.status(201).json({ id });
      return;
    }

    const uploadToken = randomBytes(32).toString('base64url');
    const visitor = ipKey(req.get('x-client-ip') || 'unknown');
    const accepted = await locked(async () => {
      const previous = halfUploads.get(visitor);
      if (previous) await dropUpload(previous);
      if (!(await fits(file.size))) return false;
      await writeFile(path.join(dir, id), '', { flag: 'wx' });
      await messages.insertOne({ ...doc, file, token: sha256(uploadToken), received: 0, activeAt: doc.at });
      halfUploads.set(visitor, id);
      return true;
    });
    if (!accepted) {
      res.status(507).json({ error: NO_ROOM });
      return;
    }
    res.status(201).json({ id, uploadToken });
  };

  // Messages with a chunk on its way: their next one waits outside, unread
  const uploading = new Set<string>();
  const forbidden = { error: 'Invalid upload token' };

  // Before the body is read: a stranger must not make the server hold 4 MB
  const admit: RequestHandler = async (req, res, next) => {
    const id = String(req.params.id);
    const found = await messages.findOne({ _id: id });
    if (!found?.token || sha256(req.get('x-upload-token') ?? '') !== found.token) {
      res.status(403).json(forbidden);
      return;
    }
    if (res.destroyed) return; // gone while we looked: "close" will not fire again
    if (uploading.has(id)) {
      res.status(429).json({ error: 'Another chunk is still uploading' });
      return;
    }
    uploading.add(id);
    res.once('close', () => uploading.delete(id));
    next();
  };

  const chunk: RequestHandler = async (req, res) => {
    const offset = req.get('x-offset') ?? '';
    const data: unknown = req.body;
    await locked(async () => {
      const found = await messages.findOne({ _id: String(req.params.id) });
      // Deleted while the chunk was arriving
      if (!found) {
        res.status(403).json(forbidden);
        return;
      }
      const { _id, file, complete, received = 0 } = found;
      const target = path.join(dir, _id);
      // A power cut can leave the file shorter than Mongo says: go back, never pad it with zeros
      const onDisk = complete ? received : (await stat(target)).size;
      if (onDisk < received) {
        await messages.updateOne({ _id }, { $set: { received: onDisk } });
        res.status(409).json({ error: 'Unexpected offset', received: onDisk });
        return;
      }
      // The browser carries on from `received`; equal to the size means there is nothing left
      if (complete || offset !== String(received)) {
        res.status(409).json({ error: 'Unexpected offset', received });
        return;
      }
      if (!Buffer.isBuffer(data) || !data.length || received + data.length > file!.size) {
        res.status(400).json({ error: 'Invalid chunk' });
        return;
      }
      if (!(await fits(data.length))) {
        await dropUpload(_id);
        res.status(507).json({ error: NO_ROOM });
        return;
      }
      // Anything after `received` is left from a chunk that was not finished: dropped
      await truncate(target, received);
      await appendFile(target, data);
      const total = received + data.length;
      const done = total === file!.size;
      await messages.updateOne({ _id }, { $set: { received: total, complete: done, activeAt: new Date() } });
      if (done) notify(found);
      res.json({ received: total, done });
    });
  };

  // Behind the admin session
  const admin = express.Router();

  admin.get('/', async (_req, res) => {
    const list = await messages.find({ complete: true }).sort({ at: -1 }).toArray();
    res.json({
      messages: list.map(({ _id, at, name, email, message, read, file }) => ({ id: _id, at, name, email, message, read, file })),
      used: await used(),
      max: maxBytes,
    });
  });

  admin.put('/:id', async (req, res) => {
    const read: unknown = req.body?.read;
    if (typeof read !== 'boolean') {
      res.status(400).json({ error: 'Falta indicar si está leído' });
      return;
    }
    const { matchedCount } = await messages.updateOne({ _id: req.params.id }, { $set: { read } });
    if (matchedCount) res.json({ ok: true });
    else res.status(404).json({ error: 'Ese mensaje ya no existe' });
  });

  // For good, without a trash: it is how space is freed
  admin.delete('/:id', async (req, res) => {
    const found = await locked(async () => {
      const message = await messages.findOne({ _id: req.params.id });
      if (!message) return false;
      await rm(path.join(dir, message._id), { force: true });
      await messages.deleteOne({ _id: message._id });
      return true;
    });
    if (found) res.json({ ok: true });
    else res.status(404).json({ error: 'Ese mensaje ya no existe' });
  });

  // Always a download, never shown: a stranger uploaded it. Range requests resume it
  admin.get('/:id/file', async (req, res) => {
    const found = await messages.findOne({ _id: req.params.id, complete: true });
    if (!found?.file) {
      res.status(404).json({ error: 'Ese fichero no existe' });
      return;
    }
    res.download(found._id, found.file.name, {
      root: dir,
      headers: { 'Content-Type': 'application/octet-stream', 'X-Content-Type-Options': 'nosniff' },
    });
  });

  // Only abandoned uploads and files left without a message
  const cleanup = () =>
    locked(async () => {
      const old = new Date(Date.now() - STALE_MS);
      const tooLong = new Date(Date.now() - MAX_UPLOAD_MS);
      const abandoned = { complete: false, $or: [{ activeAt: { $lt: old } }, { at: { $lt: tooLong } }] };
      for (const { _id } of await messages.find(abandoned).toArray()) await dropUpload(_id);
      // Only names like ours, in case the folder is not the right one
      for (const name of (await readdir(dir)).filter((entry) => /^[0-9a-f]{32}$/.test(entry))) {
        const file = path.join(dir, name);
        if ((await stat(file)).mtime < old && !(await messages.findOne({ _id: name }))) await rm(file);
      }
    });

  function scheduleCleanup(): void {
    const run = () => cleanup().catch((err) => console.error('[contact] cleanup', err));
    run();
    setInterval(run, CLEANUP_MS).unref();
  }

  return {
    open: [rateLimit, express.json({ limit: '64kb' }), open],
    chunk: [admit, express.raw({ type: () => true, limit: MAX_CHUNK_BYTES }), chunk],
    admin,
    cleanup,
    scheduleCleanup,
  };
}
