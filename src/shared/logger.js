import pino from 'pino';
import { config } from './config.js';
import { context } from './context.js';

/** Paths that must never reach a log line. */
export const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-ua-signature"]',
  'req.headers["idempotency-key"]',
  'res.headers["set-cookie"]',
  'password',
  '*.password',
  'passwordHash',
  '*.passwordHash',
  'apiKey',
  '*.apiKey',
  'webhookSecret',
  '*.webhookSecret',
  'secret',
  '*.secret',
  'token',
  '*.token',
  'guestName',
  '*.guestName',
  'rooms[*].guestName',
  '*.rooms[*].guestName',
  '*.*.rooms[*].guestName',
];

export const logger = pino({
  level: config.logLevel,
  base: { service: 'universal-api' },
  timestamp: pino.stdTimeFunctions.isoTime,
  redact: { paths: REDACT_PATHS, censor: '[redacted]' },
  formatters: {
    level: (label) => ({ level: label }),
  },
  mixin() {
    const store = context.getStore();
    if (!store) return {};
    const fields = {};
    if (store.requestId) fields.requestId = store.requestId;
    if (store.jobId) fields.jobId = store.jobId;
    return fields;
  },
});

/**
 * Alerts in the MVP are warn lines flagged with alert: true, plus /v1/admin/alerts.
 * @param {string} type
 * @param {Record<string, unknown>} fields
 * @param {string} message
 */
export function logAlert(type, fields, message) {
  logger.warn({ alert: true, alertType: type, ...fields }, message);
}
