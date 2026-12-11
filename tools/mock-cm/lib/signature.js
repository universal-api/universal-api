import { createHmac, timingSafeEqual } from 'node:crypto';

/** Tolerance for the signature timestamp, against replay of old deliveries. */
export const SIGNATURE_WINDOW_SECONDS = 300;

/**
 * Verify X-UA-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">.
 * @param {string} secret
 * @param {string | undefined} header
 * @param {string} rawBody exactly the bytes received
 * @param {number} [nowSeconds]
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function verifySignature(
  secret,
  header,
  rawBody,
  nowSeconds = Math.floor(Date.now() / 1000),
) {
  if (!header) return { ok: false, reason: 'missing signature' };
  const parts = Object.fromEntries(
    header.split(',').map((part) => {
      const index = part.indexOf('=');
      return [part.slice(0, index).trim(), part.slice(index + 1).trim()];
    }),
  );
  const timestamp = Number(parts.t);
  if (!Number.isInteger(timestamp) || !parts.v1)
    return { ok: false, reason: 'malformed signature' };
  if (Math.abs(nowSeconds - timestamp) > SIGNATURE_WINDOW_SECONDS) {
    return { ok: false, reason: 'timestamp outside the tolerance window' };
  }
  const expected = createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(parts.v1);
  if (a.length !== b.length || !timingSafeEqual(a, b))
    return { ok: false, reason: 'bad signature' };
  return { ok: true };
}
