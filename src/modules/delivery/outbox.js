/**
 * Webhook outbox. A delivery row is written in the same transaction as the change it
 * announces; the worker sends it after commit. PostgreSQL is the source of truth, Redis
 * only carries "send this now / at this time" jobs, and a sweeper re-queues anything due.
 */
import { prisma } from '../../shared/db.js';
import { config } from '../../shared/config.js';
import { now } from '../../shared/clock.js';
import { newId } from '../../shared/ids.js';
import { hmacSha256 } from '../../shared/crypto.js';
import { invalidState, notFound } from '../../shared/errors.js';
import { logger, logAlert } from '../../shared/logger.js';
import { toIso } from '../../shared/dates.js';
import { decodeCursor, newestFirstAfter, parseLimit, toPage } from '../../shared/pagination.js';
import { webhookDeliveriesTotal } from '../../shared/metrics.js';
import { captureException } from '../../shared/sentry.js';
import { recordAudit } from '../audit/index.js';
import * as mapping from '../mapping/index.js';
import * as partners from '../partners/index.js';
import { queueAttempt } from './queue.js';

const USER_AGENT = 'UniversalAPI-Webhooks/1';
const MAX_ERROR_LENGTH = 500;

/** Webhook target (url + secret) of a provider or a partner; url may be null for partners. */
async function targetOf(targetType, targetId) {
  return targetType === 'provider'
    ? mapping.getProviderWebhookTarget(targetId)
    : partners.getPartnerWebhookTarget(targetId);
}

/**
 * Write a delivery in the caller's transaction. Call `dispatch(id)` after commit.
 * Partners without a webhook URL get no deliveries (they poll GET /bookings); returns null.
 * @param {import('@prisma/client').Prisma.TransactionClient} tx
 * @param {{ targetType: 'provider' | 'partner', targetId: string, event: string,
 *   payload: object, bookingId?: string }} delivery
 * @returns {Promise<string | null>} delivery id
 */
export async function enqueueDelivery(tx, delivery) {
  if (delivery.targetType === 'partner') {
    const target = await partners.getPartnerWebhookTarget(delivery.targetId);
    if (!target?.url) return null;
  }
  const id = newId('dlv');
  await tx.webhookDelivery.create({
    data: {
      id,
      targetType: delivery.targetType,
      targetId: delivery.targetId,
      event: delivery.event,
      payload: delivery.payload,
      bookingId: delivery.bookingId ?? null,
      status: 'pending',
      attempts: 0,
      nextAttemptAt: now(),
    },
  });
  return id;
}

/** Queue the first attempt of deliveries written in a committed transaction. */
export async function dispatch(...ids) {
  for (const id of ids.filter(Boolean)) {
    try {
      await queueAttempt(id, 0, 0);
    } catch (err) {
      logger.warn({ err, deliveryId: id }, 'could not queue delivery; the sweeper will');
    }
  }
}

/**
 * X-UA-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">.
 * @param {string} secret
 * @param {string} body exact bytes sent
 * @param {number} timestamp unix seconds
 */
export function signatureHeader(secret, body, timestamp) {
  return `t=${timestamp},v1=${hmacSha256(secret, `${timestamp}.${body}`).toString('hex')}`;
}

/**
 * One delivery attempt. Success is any 2xx within WEBHOOK_TIMEOUT_MS; redirects are not
 * followed. On failure the next attempt follows WEBHOOK_RETRY_SCHEDULE; after the last one
 * the delivery is failed and an alert raised.
 * @param {string} id
 * @returns {Promise<'delivered' | 'retry' | 'failed' | 'skipped'>}
 */
export async function attemptDelivery(id) {
  // Claim: only a pending, due delivery is attempted, by one worker at a time.
  const claimed = await prisma.$queryRaw`
    UPDATE webhook_deliveries
    SET attempts = attempts + 1, next_attempt_at = NULL, updated_at = now()
    WHERE id = ${id} AND status = 'pending'
      AND (next_attempt_at IS NULL OR next_attempt_at <= ${now()})
    RETURNING id, target_type AS "targetType", target_id AS "targetId", event, payload,
              attempts`;
  if (claimed.length === 0) return 'skipped';
  const delivery = claimed[0];

  let error = null;
  try {
    const target = await targetOf(delivery.targetType, delivery.targetId);
    if (!target?.url) throw new Error('No webhook URL configured');
    const body = JSON.stringify(delivery.payload);
    const timestamp = Math.floor(now().getTime() / 1000);
    const response = await fetch(target.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': USER_AGENT,
        'X-UA-Event': delivery.event,
        'X-UA-Delivery-Id': delivery.id,
        'X-UA-Signature': signatureHeader(target.secret, body, timestamp),
      },
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(config.webhooks.timeoutMs),
    });
    // Drain the body so the connection can be reused; its content is not used.
    await response.arrayBuffer().catch(() => {});
    if (response.status < 200 || response.status > 299) error = `HTTP ${response.status}`;
  } catch (err) {
    error =
      err.name === 'TimeoutError' ? `Timed out after ${config.webhooks.timeoutMs} ms` : err.message;
  }

  const target = delivery.targetType;
  if (error === null) {
    await prisma.webhookDelivery.update({
      where: { id },
      data: { status: 'delivered', deliveredAt: now(), lastError: null },
    });
    webhookDeliveriesTotal.inc({ target, result: 'delivered' });
    logger.info(
      { deliveryId: id, event: delivery.event, attempt: delivery.attempts },
      'webhook delivered',
    );
    return 'delivered';
  }

  const schedule = config.webhooks.retrySchedule;
  const lastError = error.slice(0, MAX_ERROR_LENGTH);
  if (delivery.attempts > schedule.length) {
    await prisma.webhookDelivery.update({
      where: { id },
      data: { status: 'failed', lastError },
    });
    webhookDeliveriesTotal.inc({ target, result: 'failed' });
    logAlert(
      'delivery_failed',
      { deliveryId: id, event: delivery.event, targetType: target, targetId: delivery.targetId },
      'webhook delivery failed after every retry',
    );
    return 'failed';
  }
  const delaySeconds = schedule[delivery.attempts - 1];
  await prisma.webhookDelivery.update({
    where: { id },
    data: { lastError, nextAttemptAt: new Date(now().getTime() + delaySeconds * 1000) },
  });
  webhookDeliveriesTotal.inc({ target, result: 'retry' });
  logger.warn(
    {
      deliveryId: id,
      event: delivery.event,
      attempt: delivery.attempts,
      error: lastError,
      delaySeconds,
    },
    'webhook attempt failed; will retry',
  );
  try {
    await queueAttempt(id, delivery.attempts, delaySeconds * 1000);
  } catch (err) {
    captureException(err, { deliveryId: id });
    logger.warn({ err, deliveryId: id }, 'could not queue retry; the sweeper will');
  }
  return 'retry';
}

/**
 * Pending deliveries whose time has come and that have no live job (lost Redis job, crash
 * between commit and dispatch) are queued again.
 */
export async function sweepDueDeliveries() {
  const graceMs = config.webhooks.sweepAfterSeconds * 1000;
  const rows = await prisma.webhookDelivery.findMany({
    where: {
      status: 'pending',
      OR: [
        { nextAttemptAt: { lte: new Date(now().getTime() - graceMs) } },
        // Claimed but never finished (worker died mid-attempt).
        { nextAttemptAt: null, updatedAt: { lte: new Date(now().getTime() - graceMs) } },
      ],
    },
    orderBy: { createdAt: 'asc' },
    select: { id: true, attempts: true, nextAttemptAt: true },
    take: 500,
  });
  let queued = 0;
  for (const row of rows) {
    if (row.nextAttemptAt === null) {
      await prisma.webhookDelivery.update({
        where: { id: row.id },
        data: { nextAttemptAt: now() },
      });
    }
    if (await queueAttempt(row.id, row.attempts, 0)) queued += 1;
  }
  if (queued > 0) logger.warn({ queued }, 'sweeper re-queued webhook deliveries');
  return queued;
}

function toView(row) {
  return {
    id: row.id,
    targetType: row.targetType,
    targetId: row.targetId,
    event: row.event,
    status: row.status,
    attempts: row.attempts,
    nextAttemptAt: toIso(row.nextAttemptAt),
    lastError: row.lastError,
    deliveredAt: toIso(row.deliveredAt),
    bookingId: row.bookingId,
    payload: row.payload,
    createdAt: row.createdAt.toISOString(),
  };
}

/** @param {{ status?: string, limit?: unknown, cursor?: unknown }} query */
export async function listDeliveries(query) {
  const limit = parseLimit(query.limit);
  const rows = await prisma.webhookDelivery.findMany({
    where: {
      ...(query.status ? { status: query.status } : {}),
      ...newestFirstAfter(decodeCursor(query.cursor)),
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: limit + 1,
  });
  const page = toPage(rows, limit, (row) => ({ c: row.createdAt.toISOString(), i: row.id }));
  return { data: page.data.map(toView), nextCursor: page.nextCursor };
}

/** Restart a failed delivery from the first attempt; audited. */
export async function retryDelivery(id, { actor }) {
  const row = await prisma.$transaction(async (tx) => {
    const before = await tx.webhookDelivery.findUnique({ where: { id } });
    if (!before) throw notFound('Delivery not found');
    if (before.status !== 'failed') {
      throw invalidState(`Only failed deliveries can be retried (status is ${before.status})`);
    }
    const after = await tx.webhookDelivery.update({
      where: { id },
      data: { status: 'pending', attempts: 0, nextAttemptAt: now() },
    });
    await recordAudit(tx, {
      actor,
      action: 'delivery.retry',
      entity: 'webhook_delivery',
      entityId: id,
      before: { status: before.status, attempts: before.attempts, lastError: before.lastError },
      after: { status: after.status },
    });
    return after;
  });
  await dispatch(row.id);
  return toView(row);
}

/** Deliveries of one booking, oldest first (for tests and admin views). */
export async function listDeliveriesOfBooking(bookingId) {
  const rows = await prisma.webhookDelivery.findMany({
    where: { bookingId },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  return rows.map(toView);
}

/** Failed deliveries, for /admin/alerts. */
export async function failedDeliveryAlerts() {
  const rows = await prisma.webhookDelivery.findMany({
    where: { status: 'failed' },
    orderBy: { updatedAt: 'desc' },
    take: 200,
  });
  return rows.map((row) => ({
    type: 'delivery_failed',
    severity: row.targetType === 'provider' ? 'critical' : 'warning',
    message: `${row.event} to ${row.targetType} ${row.targetId} failed: ${row.lastError ?? 'unknown error'}`,
    entity: 'webhook_delivery',
    entityId: row.id,
    since: row.updatedAt.toISOString(),
    details: {
      event: row.event,
      targetType: row.targetType,
      targetId: row.targetId,
      bookingId: row.bookingId,
      attempts: row.attempts,
    },
  }));
}
