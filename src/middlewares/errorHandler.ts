import { Request, Response, NextFunction } from 'express';
import { AppError } from '../utils/AppError';
import { logger } from '../utils/logger';

export const errorHandler = (
  err: AppError,
  _req: Request,
  res: Response,
  _next: NextFunction,
): void => {
  const isKnownError = err instanceof AppError;
  const statusCode = isKnownError ? err.statusCode : 500;
  const message = err.message || 'Internal Server Error';

  logger.error(`[HTTP ${statusCode}] ${message}`, err);

  res.status(statusCode).json({
    status: 'error',
    message,
    timestamp: new Date().toISOString(),
  });
};