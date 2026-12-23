import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import type { RequestHandler } from 'express';
import type { Db } from 'mongodb';
import { rateLimiter } from './contact.ts';
import { collections } from './db.ts';

// OWASP Password Storage Cheat Sheet: scrypt N=2^17, r=8, p=1 (128 MB per hash).
// Stored next to each hash, so they can be raised later without locking anyone out
const COST = { N: 2 ** 17, r: 8, p: 1 };
const SESSION_MS = 12 * 60 * 60 * 1000;

const attempts = rateLimiter(5, 15 * 60 * 1000);

export const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

function derive(password: string, salt: Buffer, { N, r, p }: typeof COST): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 64, { N, r, p, maxmem: 256 * 1024 * 1024 }, (err, key) =>
      err ? reject(err) : resolve(key),
    );
  });
}

// There is only one user: this one replaces whoever was there and closes every session
export async function setUser(db: Db, name: string, password: string): Promise<void> {
  const { users, sessions } = collections(db);
  if ([...password].length < 12) throw new Error('La contraseña tiene que tener al menos 12 caracteres');

  const salt = randomBytes(16);
  const hash = await derive(password, salt, COST);
  const user = { salt: salt.toString('hex'), hash: hash.toString('hex'), ...COST };
  await users.replaceOne({ _id: name }, user, { upsert: true });
  await users.deleteMany({ _id: { $ne: name } });
  await sessions.deleteMany({});
}

export function login(db: Db): RequestHandler {
  const { users, sessions } = collections(db);

  return async (req, res) => {
    const ip = req.get('x-client-ip') || 'unknown';
    // Counted before hashing, so a burst of requests cannot all slip under the limit
    if (attempts.limited(ip)) {
      res.status(429).json({ error: 'Demasiados intentos. Prueba dentro de 15 minutos' });
      return;
    }

    const { user, password } = req.body ?? {};
    // Only strings: an object here would be a query operator
    const found = typeof user === 'string' ? await users.findOne({ _id: user }) : null;
    // Hashed even without a user, so both answers take the same time
    const salt = found ? Buffer.from(found.salt, 'hex') : randomBytes(16);
    const hash = await derive(typeof password === 'string' ? password : '', salt, found ?? COST);

    if (!found || !timingSafeEqual(hash, Buffer.from(found.hash, 'hex'))) {
      res.status(401).json({ error: 'Usuario o contraseña incorrectos' });
      return;
    }

    attempts.clear(ip);
    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + SESSION_MS);
    await sessions.insertOne({ _id: sha256(token), user: found._id, expiresAt });
    res.json({ token, expiresAt });
  };
}

export function requireSession(db: Db): RequestHandler {
  const { sessions } = collections(db);

  return async (req, res, next) => {
    const token = req.get('x-session');
    // The date is checked here too: Mongo takes a while to drop expired documents
    const session = token && (await sessions.findOne({ _id: sha256(token), expiresAt: { $gt: new Date() } }));
    if (!session) {
      res.status(401).json({ error: 'Sesión no válida: vuelve a entrar' });
      return;
    }
    res.locals.session = session;
    next();
  };
}
