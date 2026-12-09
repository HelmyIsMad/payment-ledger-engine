import { getConfig } from '../config/env.js';
import { AppError } from './errors.js';

/**
 * Guards admin/cron endpoints (reconciliation run, webhook retry, cron jobs)
 * with CRON_SECRET, sent as `x-cron-secret: <secret>` or
 * `Authorization: Bearer <secret>` (the latter is what Vercel Cron sends).
 * Fails closed: if CRON_SECRET is unset the endpoint is unavailable (503).
 */
export function requireCronSecret(req, res, next) {
  const expected = getConfig().cronSecret;
  if (!expected) {
    return next(new AppError(503, 'secret_not_configured', 'CRON_SECRET is not configured'));
  }
  const header = req.get('x-cron-secret') || '';
  const bearer = (req.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (header === expected || bearer === expected) return next();
  return next(new AppError(401, 'unauthorized', 'Missing or invalid cron secret'));
}
