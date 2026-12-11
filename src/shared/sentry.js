import * as Sentry from '@sentry/node';
import { config } from './config.js';

let enabled = false;

/** Sentry runs only when SENTRY_DSN is set. */
export function initSentry(processName) {
  if (!config.sentryDsn) return;
  Sentry.init({
    dsn: config.sentryDsn,
    environment: config.appEnv,
    serverName: processName,
    sendDefaultPii: false,
    tracesSampleRate: 0,
  });
  enabled = true;
}

/**
 * @param {unknown} err
 * @param {Record<string, unknown>} [extra]
 */
export function captureException(err, extra) {
  if (enabled) Sentry.captureException(err, extra ? { extra } : undefined);
}

export async function flushSentry() {
  if (enabled) await Sentry.flush(2000);
}
