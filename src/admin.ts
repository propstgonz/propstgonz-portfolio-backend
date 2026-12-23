import express from 'express';
import type { Db } from 'mongodb';
import { collections } from './db.ts';

// Everything under /admin: the session is already checked
export function adminRouter(db: Db) {
  const { sessions } = collections(db);
  const router = express.Router();

  router.get('/me', (_req, res) => {
    res.json({ user: res.locals.session.user });
  });

  router.post('/logout', async (_req, res) => {
    await sessions.deleteOne({ _id: res.locals.session._id });
    res.status(204).end();
  });

  return router;
}
