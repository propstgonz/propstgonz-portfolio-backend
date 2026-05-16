import { NextFunction, Request, Response } from 'express';
import * as postsServices from '../services/postsServices';
import { logger } from '../utils/logger';
import { BlogPostResponse } from '../types/index';

export const getAllPosts = async (
  _req: Request,
  res: Response<BlogPostResponse>,
  next: NextFunction,
): Promise<void> => {
  try {
    const posts = await postsServices.getAllPosts();

    const cacheControl = process.env.CACHE_CONTROL || 'public, max-age=3600, s-maxage=86400';
    res.set('Cache-Control', cacheControl);

    res.status(200).json({
      status: 'success',
      data: posts,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    logger.error('Error in getAllPosts controller', error);
    next(error);
  }
};