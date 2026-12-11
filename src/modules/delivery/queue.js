import { QUEUE_NAMES, addUniqueJob } from '../../shared/queue.js';

export const DELIVERY_JOB = 'deliver-webhook';

/**
 * One job per (delivery, attempt number): the retry schedule lives in the database row, not
 * in BullMQ backoff. A live job with the same id means the attempt is already queued.
 * @param {string} deliveryId
 * @param {number} attempt attempts already made
 * @param {number} delayMs
 */
export function queueAttempt(deliveryId, attempt, delayMs) {
  return addUniqueJob(
    QUEUE_NAMES.delivery,
    DELIVERY_JOB,
    { deliveryId },
    `${deliveryId}-${attempt}`,
    {
      delay: delayMs,
      attempts: 1,
      removeOnComplete: { age: 3600, count: 10_000 },
      removeOnFail: { age: 7 * 24 * 3600 },
    },
  );
}
