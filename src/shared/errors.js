/**
 * Domain and HTTP errors. Every error that reaches a client is an AppError,
 * mapped to { error: { code, message, details, requestId } } by the error handler.
 */
export class AppError extends Error {
  /**
   * @param {number} status
   * @param {string} code
   * @param {string} message
   * @param {Record<string, unknown>} [details]
   */
  constructor(status, code, message, details) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.details = details ?? {};
  }

  /** Errors that retrying cannot fix (bad input, unknown codes, illegal state). */
  get permanent() {
    return this.status < 500;
  }
}

export const validationError = (message, details) =>
  new AppError(400, 'validation_error', message, details);
export const unauthorized = (message = 'Missing or invalid credentials') =>
  new AppError(401, 'unauthorized', message);
export const forbidden = (message = 'Not allowed') => new AppError(403, 'forbidden', message);
export const notFound = (message = 'Resource not found') => new AppError(404, 'not_found', message);
export const notAvailable = (message = 'Not available', details) =>
  new AppError(409, 'not_available', message, details);
export const priceChanged = (message, details) =>
  new AppError(409, 'price_changed', message, details);
export const invalidState = (message, details) =>
  new AppError(409, 'invalid_state', message, details);
export const payloadTooLarge = (message = 'Payload too large') =>
  new AppError(413, 'payload_too_large', message);
export const mappingError = (message, details) =>
  new AppError(422, 'mapping_error', message, details);
export const idempotencyMismatch = (message, details) =>
  new AppError(422, 'idempotency_mismatch', message, details);
export const offerExpired = (message = 'The offer has expired; search again') =>
  new AppError(422, 'offer_expired', message);
export const rateLimited = (message = 'Too many requests') =>
  new AppError(429, 'rate_limited', message);
export const unavailable = (message = 'Service unavailable') =>
  new AppError(503, 'unavailable', message);
