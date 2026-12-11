import { Worker } from 'bullmq';
import { prisma, lockProperty, isTransientDbError, LONG_TX } from '../../shared/db.js';
import { config } from '../../shared/config.js';
import { now } from '../../shared/clock.js';
import { AppError, mappingError } from '../../shared/errors.js';
import { logger, logAlert } from '../../shared/logger.js';
import { createRedis } from '../../shared/redis.js';
import { QUEUE_NAMES } from '../../shared/queue.js';
import { runWithContext } from '../../shared/context.js';
import { ariMessagesTotal, ariProcessingDuration } from '../../shared/metrics.js';
import { captureException } from '../../shared/sentry.js';
import * as ari from '../ari/index.js';
import * as catalog from '../catalog/index.js';
import * as mapping from '../mapping/index.js';
import { enqueueMessage } from './queue.js';

/** Swap CM codes for internal ids; any unknown code fails the whole message. */
async function mapMessage(tx, connectionId, payload) {
  const roomTypeCodes = new Set();
  const ratePlanCodes = new Set();
  for (const list of [payload.availability, payload.rates, payload.restrictions]) {
    for (const item of list) {
      roomTypeCodes.add(item.roomTypeCode);
      if (item.ratePlanCode !== undefined) ratePlanCodes.add(item.ratePlanCode);
    }
  }
  const maps = await mapping.mapCodes(
    connectionId,
    { roomTypeCodes: [...roomTypeCodes], ratePlanCodes: [...ratePlanCodes] },
    tx,
  );
  if (maps.unknownRoomTypeCodes.length > 0 || maps.unknownRatePlanCodes.length > 0) {
    throw mappingError('Unknown codes in ARI message', {
      unknownRoomTypeCodes: maps.unknownRoomTypeCodes,
      unknownRatePlanCodes: maps.unknownRatePlanCodes,
    });
  }
  const withIds = (item) => ({
    ...item,
    roomTypeId: maps.roomTypes.get(item.roomTypeCode),
    ratePlanId: item.ratePlanCode === undefined ? undefined : maps.ratePlans.get(item.ratePlanCode),
  });
  return {
    availability: payload.availability.map(withIds),
    rates: payload.rates.map(withIds),
    restrictions: payload.restrictions.map(withIds),
  };
}

async function markFailed(id, error) {
  await prisma.inboundMessage.update({
    where: { id },
    data: { status: 'failed', error, processedAt: now() },
  });
  ariMessagesTotal.inc({ status: 'failed' });
}

/**
 * Apply one inbound message: lock the hotel, map codes, write newer-wins, update the
 * horizon and mark the message processed, all in one transaction.
 *
 * Permanent errors (unknown codes, invalid data) fail the message at once. Transient errors
 * are rethrown for BullMQ to retry; on the last attempt the message is failed.
 * @param {string} id inbound message id
 * @param {{ attempt: number, maxAttempts: number }} [run]
 * @returns {Promise<'processed' | 'failed' | 'skipped'>}
 */
export async function processMessage(id, run = { attempt: 1, maxAttempts: 1 }) {
  const message = await prisma.inboundMessage.findUnique({ where: { id } });
  if (!message || message.status === 'processed' || message.status === 'failed') return 'skipped';

  await prisma.inboundMessage.update({
    where: { id },
    data: { status: 'processing', attempts: { increment: 1 } },
  });

  const stopTimer = ariProcessingDuration.startTimer();
  try {
    const result = await prisma.$transaction(async (tx) => {
      const connection = await mapping.getConnection(message.connectionId, tx);
      await lockProperty(tx, connection.propertyId);

      // Re-read under the lock: a concurrent run may have finished this message.
      const [current] = await tx.$queryRaw`
        SELECT status FROM inbound_messages WHERE id = ${id} FOR UPDATE`;
      if (current.status === 'processed' || current.status === 'failed') return null;

      const mapped = await mapMessage(tx, connection.id, message.payload);
      const counts = await ari.applyAri(tx, { sentAt: message.sentAt, ...mapped });
      const roomTypeIds = await catalog.listActiveRoomTypeIds(connection.propertyId, tx);
      const horizonDate = await ari.computeHorizon(tx, roomTypeIds);
      await mapping.recordConnectionSync(tx, connection.id, {
        lastMessageAt: now(),
        horizonDate,
      });
      await tx.inboundMessage.update({
        where: { id },
        data: {
          status: 'processed',
          appliedCount: counts.applied,
          skippedCount: counts.skipped,
          error: null,
          processedAt: now(),
        },
      });
      return counts;
    }, LONG_TX);

    if (!result) return 'skipped';
    ariMessagesTotal.inc({ status: 'processed' });
    logger.info({ inboundMessageId: id, ...result }, 'ARI message processed');
    return 'processed';
  } catch (err) {
    if (err instanceof AppError && err.permanent) {
      await markFailed(id, { code: err.code, message: err.message, details: err.details });
      logAlert('message_failed', { inboundMessageId: id, code: err.code }, 'ARI message failed');
      return 'failed';
    }
    const lastAttempt = run.attempt >= run.maxAttempts;
    logger.warn(
      { err, inboundMessageId: id, attempt: run.attempt, transient: isTransientDbError(err) },
      lastAttempt ? 'ARI message failed after the last attempt' : 'ARI message attempt failed',
    );
    if (lastAttempt) {
      await markFailed(id, { code: 'internal_error', message: 'Processing failed after retries' });
      logAlert('message_failed', { inboundMessageId: id }, 'ARI message failed after retries');
      captureException(err, { inboundMessageId: id });
    }
    throw err;
  } finally {
    stopTimer();
  }
}

/**
 * Messages still waiting after ARI_SWEEP_AFTER_SECONDS are queued again, so a lost Redis
 * job never loses data. Messages with a live job are left alone.
 */
export async function sweepPendingMessages() {
  const before = new Date(now().getTime() - config.ari.sweepAfterSeconds * 1000);
  const rows = await prisma.inboundMessage.findMany({
    where: { status: { in: ['received', 'processing'] }, receivedAt: { lt: before } },
    orderBy: { receivedAt: 'asc' },
    select: { id: true },
    take: 500,
  });
  let requeued = 0;
  for (const row of rows) {
    if (await enqueueMessage(row.id)) requeued += 1;
  }
  if (requeued > 0) logger.warn({ requeued }, 'sweeper re-queued ARI messages');
  return requeued;
}

/** BullMQ worker for the ari queue. */
export function startAriWorker() {
  const worker = new Worker(
    QUEUE_NAMES.ari,
    async (job) =>
      runWithContext({ jobId: `ari:${job.id}` }, () =>
        processMessage(job.data.inboundMessageId, {
          attempt: job.attemptsMade + 1,
          maxAttempts: job.opts.attempts ?? 1,
        }),
      ),
    {
      connection: createRedis('ari-worker'),
      prefix: config.queuePrefix,
      concurrency: config.ari.workerConcurrency,
    },
  );
  worker.on('error', (err) => logger.error({ err }, 'ari worker error'));
  return worker;
}
