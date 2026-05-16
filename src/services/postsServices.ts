import { prisma } from '../utils/prisma';
import { cacheManager } from '../utils/cache';
import { logger } from '../utils/logger';
import { BlogPost } from '../types/index';

const CACHE_KEY = 'posts:all';
const CACHE_TTL = parseInt(process.env.CACHE_TTL || '3600');

export const getAllPosts = async (): Promise<BlogPost[]> => {
  try {
    const cachedPosts = cacheManager.get<BlogPost[]>(CACHE_KEY);
    if (cachedPosts) {
      logger.debug('Posts retrieved from cache');
      return cachedPosts;
    }

    const posts = await prisma.blogpost.findMany({
      select: {
        id: true,
        url: true,
      },
    });

    cacheManager.set(CACHE_KEY, posts, CACHE_TTL);
    logger.info('Posts retrieved and cached', { count: posts.length });
    return posts;
  } catch (error) {
    logger.error('DB error:', error);
    throw new Error('Failed to retrieve posts');
  }
};

export const clearPostsCache = (): void => {
  cacheManager.delete(CACHE_KEY);
  logger.info('Posts cache cleared');
};