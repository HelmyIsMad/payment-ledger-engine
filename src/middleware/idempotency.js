import { badRequest } from './errors.js';

/**
 * Requires an Idempotency-Key header on mutating payment endpoints.
 * The key itself is claimed/persisted by the idempotency service
 * (src/modules/payments/idempotency.service.js); this only validates shape.
 */
export function requireIdempotencyKey(req, res, next) {
  const key = req.get('Idempotency-Key');
  if (!key || !key.trim()) {
    return next(badRequest('Idempotency-Key header is required', 'missing_idempotency_key'));
  }
  if (key.length > 255) {
    return next(badRequest('Idempotency-Key must be at most 255 characters', 'invalid_idempotency_key'));
  }
  req.idempotencyKey = key.trim();
  return next();
}
