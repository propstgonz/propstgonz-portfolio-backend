import express from 'express';
import dotenv from 'dotenv';
import cors from 'cors';

import { prisma } from './utils/prisma';
import { cacheManager } from './utils/cache';
import { logger } from './utils/logger';
import { errorHandler } from './middlewares/errorHandler';

import postsRoutes from './routes/postsRoutes';

dotenv.config();
const app = express();

app.use(cors());
app.use(express.json());

app.use('/api/posts', postsRoutes);

app.get('/ping-db', async (_req, res) => {
  try {
    const count = await prisma.blogpost.count();
    res.send(`Database connected, posts collection has ${count} documents.`);
  } catch (err) {
    logger.error('Database connection error:', err);
    res.status(500).send('Database connection failed');
  }
});

app.use(errorHandler);

const port = process.env.PORT ? Number(process.env.PORT) : 3000;

const server = app.listen(port, '0.0.0.0', () => {
  logger.info(`Server running on http://0.0.0.0:${port}`);
});

const gracefulShutdown = async () => {
  logger.info('Shutting down gracefully...');
  cacheManager.clear();
  await prisma.$disconnect();
  server.close(() => {
    logger.info('Server closed');
    process.exit(0);
  });
  setTimeout(() => {
    logger.error('Shutdown timeout exceeded');
    process.exit(1);
  }, 10000);
};

process.on('SIGTERM', gracefulShutdown);
process.on('SIGINT', gracefulShutdown);
