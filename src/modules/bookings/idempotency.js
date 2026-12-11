/**
 * Idempotency-Key for POST /bookings. Only successful responses are stored: an error answer
 * (price changed, not available...) is not replayed, so the partner can fix the request and
 * send it again with the same key. A key whose first request is still running gets 409.
 */
import { prisma, isUniqueViolation } from '../../shared/db.js';
import { now } from '../../shared/clock.js';
import { canonicalJson, sha256Hex } from '../../shared/crypto.js';
import { idempotencyMismatch, invalidState } from '../../shared/errors.js';

/** A claim older than this is from a crashed request and may be taken over. */
const ABANDONED_AFTER_MS = 60_000;
export const RETENTION_HOURS = 24;

/**
 * @template T
 * @param {string} partnerId
 * @param {string} key
 * @param {unknown} body request body
 * @param {() => Promise<{ status: number, body: T }>} run
 * @returns {Promise<{ status: number, body: T, replayed: boolean }>}
 */
export async function withIdempotency(partnerId, key, body, run) {
  const requestHash = sha256Hex(canonicalJson(body));
  await claim(partnerId, key, requestHash);

  let result;
  try {
    result = await run();
  } catch (err) {
    await prisma.idempotencyKey
      .delete({ where: { partnerId_key: { partnerId, key } } })
      .catch(() => {});
    throw err;
  }
  await prisma.idempotencyKey.update({
    where: { partnerId_key: { partnerId, key } },
    data: { responseStatus: result.status, responseBody: result.body },
  });
  return { ...result, replayed: false };
}

async function claim(partnerId, key, requestHash) {
  try {
    await prisma.idempotencyKey.create({ data: { partnerId, key, requestHash, createdAt: now() } });
    return;
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
  }
  const existing = await prisma.idempotencyKey.findUnique({
    where: { partnerId_key: { partnerId, key } },
  });
  if (!existing) return claim(partnerId, key, requestHash); // released in between
  if (existing.requestHash !== requestHash) {
    throw idempotencyMismatch('This Idempotency-Key was used with a different request body');
  }
  if (existing.responseStatus !== null) {
    throw Object.assign(new Error('replay'), {
      replay: { status: existing.responseStatus, body: existing.responseBody },
    });
  }
  if (now().getTime() - existing.createdAt.getTime() < ABANDONED_AFTER_MS) {
    throw invalidState('A request with this Idempotency-Key is still in progress', {
      retryAfterSeconds: 2,
    });
  }
  // Take over an abandoned claim, unless another request just did.
  const taken = await prisma.idempotencyKey.updateMany({
    where: { partnerId, key, responseStatus: null, createdAt: existing.createdAt },
    data: { createdAt: now() },
  });
  if (taken.count === 0) {
    throw invalidState('A request with this Idempotency-Key is still in progress', {
      retryAfterSeconds: 2,
    });
  }
}

/**
 * Run `run` under the key, or return the stored response of an earlier success.
 * @template T
 * @param {string} partnerId
 * @param {string} key
 * @param {unknown} body
 * @param {() => Promise<{ status: number, body: T }>} run
 */
export async function idempotent(partnerId, key, body, run) {
  try {
    return await withIdempotency(partnerId, key, body, run);
  } catch (err) {
    if (err.replay) return { ...err.replay, replayed: true };
    throw err;
  }
}

/** Daily: forget keys older than RETENTION_HOURS. */
export async function purgeIdempotencyKeys() {
  const before = new Date(now().getTime() - RETENTION_HOURS * 3600_000);
  const { count } = await prisma.idempotencyKey.deleteMany({
    where: { createdAt: { lt: before } },
  });
  return count;
}
