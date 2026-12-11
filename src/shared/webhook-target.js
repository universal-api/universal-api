import { config } from './config.js';
import { validationError } from './errors.js';
import { randomBase64Url } from './crypto.js';

/**
 * Webhook URLs must be https in production; http stays allowed elsewhere for the simulators.
 * @param {string | null | undefined} url
 */
export function assertWebhookUrlAllowed(url) {
  if (!url) return;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw validationError('webhookUrl is not a valid URL', {
      fields: [{ path: 'body.webhookUrl', message: 'invalid URL' }],
    });
  }
  const allowed = config.isProduction ? ['https:'] : ['https:', 'http:'];
  if (!allowed.includes(parsed.protocol)) {
    throw validationError('webhookUrl must use https', {
      fields: [{ path: 'body.webhookUrl', message: 'must be https' }],
    });
  }
}

/** A new webhook signing secret, shown to its owner once. */
export function newWebhookSecret() {
  return `whsec_${randomBase64Url(32)}`;
}
