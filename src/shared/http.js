import { config } from './config.js';
import { runWithContext, currentRequestId } from './context.js';
import { AppError, notFound } from './errors.js';
import { newId } from './ids.js';
import { logger } from './logger.js';
import { captureException } from './sentry.js';

const CLIENT_REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/** Accept a sane X-Request-Id or generate one, echo it, and bind it to the async context. */
export function requestContext(req, res, next) {
  const incoming = req.get('x-request-id');
  const requestId = incoming && CLIENT_REQUEST_ID.test(incoming) ? incoming : newId('req');
  req.id = requestId;
  res.set('X-Request-Id', requestId);
  runWithContext({ requestId }, next);
}

/**
 * Turn any thrown error into the public error shape.
 * @param {any} err
 * @returns {AppError}
 */
export function toAppError(err) {
  if (err instanceof AppError) return err;

  // body-parser
  if (err?.type === 'entity.too.large') {
    return new AppError(413, 'payload_too_large', 'Request body is too large');
  }
  if (err?.type === 'entity.parse.failed') {
    return new AppError(400, 'validation_error', 'Request body is not valid JSON', {
      fields: [{ path: 'body', message: 'invalid JSON' }],
    });
  }

  // express-openapi-validator
  if (Array.isArray(err?.errors) && typeof err?.status === 'number') {
    if (err.status === 400 || err.status === 415) {
      return new AppError(400, 'validation_error', 'Request does not match the API contract', {
        fields: err.errors.map((item) => ({
          path: String(item.path ?? '')
            .replace(/^\/(body|query|params|headers)\//, '$1.')
            .replace(/\//g, '.'),
          message: item.message,
        })),
      });
    }
    if (err.status === 404 || err.status === 405) return notFound();
    if (err.status === 413)
      return new AppError(413, 'payload_too_large', 'Request body is too large');
    if (err.status === 401)
      return new AppError(401, 'unauthorized', 'Missing or invalid credentials');
  }

  return new AppError(500, 'internal_error', 'Internal error');
}

export function errorHandler(err, req, res, _next) {
  const appError = toAppError(err);
  if (appError.status >= 500) {
    logger.error({ err, path: req.originalUrl, method: req.method }, 'request failed');
    captureException(err, { requestId: req.id });
  }
  const details = { ...appError.details };
  // Response-contract failures only exist in tests; show them there to make the failure readable.
  if (config.isTest && appError.status === 500 && err?.message) details.cause = err.message;
  // Rate limits (429) and idempotency keys still in progress (409) say when to retry.
  if (details.retryAfterSeconds) {
    res.set('Retry-After', String(details.retryAfterSeconds));
  }
  res.status(appError.status).json({
    error: {
      code: appError.code,
      message: appError.message,
      details,
      requestId: req.id ?? currentRequestId(),
    },
  });
}

/** Group-level 404, so unknown paths never fall through to another group. */
export function notFoundHandler(req, res, next) {
  next(notFound(`No route for ${req.method} ${req.path}`));
}
