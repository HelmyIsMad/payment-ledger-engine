export class AppError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

export const badRequest = (msg, code = 'bad_request', details) => new AppError(400, code, msg, details);
export const unauthorized = (msg = 'Unauthorized', code = 'unauthorized') => new AppError(401, code, msg);
export const notFound = (what = 'Resource') => new AppError(404, 'not_found', `${what} not found`);
export const conflict = (msg, code = 'conflict', details) => new AppError(409, code, msg, details);
export const unprocessable = (msg, code = 'unprocessable', details) => new AppError(422, code, msg, details);

export function asyncHandler(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

function mapPgError(err) {
  if (err.code === '23505') return new AppError(409, 'conflict', `Unique constraint violation: ${err.detail || err.message}`);
  if (err.code === '23514') return new AppError(422, 'unprocessable', err.message);
  if (err.code === '23503') return new AppError(422, 'unprocessable', `Referenced resource does not exist: ${err.detail || err.message}`);
  if (err.code === '55000') return new AppError(409, 'conflict', err.message);
  if (err.code === '22P02') return new AppError(422, 'unprocessable', 'Invalid identifier format');
  return null;
}

/** Central error handler. Must be registered last. Shape: {error:{code,message,details?}} */
// eslint-disable-next-line no-unused-vars
export function errorHandler(err, req, res, next) {
  const mapped = err instanceof AppError ? err : mapPgError(err) || err;
  const status = mapped.status || 500;
  if (status >= 500) console.error('[error]', err);
  res.status(status).json({
    error: {
      code: mapped.code || 'internal_error',
      message: status >= 500 && !(err instanceof AppError) ? 'Internal server error' : mapped.message,
      ...(mapped.details !== undefined ? { details: mapped.details } : {}),
    },
  });
}

export function notFoundHandler(req, res) {
  res.status(404).json({ error: { code: 'not_found', message: `Route not found: ${req.method} ${req.path}` } });
}
