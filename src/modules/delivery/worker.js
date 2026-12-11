import { Worker } from 'bullmq';
import { config } from '../../shared/config.js';
import { logger } from '../../shared/logger.js';
import { createRedis } from '../../shared/redis.js';
import { QUEUE_NAMES } from '../../shared/queue.js';
import { runWithContext } from '../../shared/context.js';
import { attemptDelivery } from './outbox.js';

/** BullMQ worker for the delivery queue. */
export function startDeliveryWorker() {
  const worker = new Worker(
    QUEUE_NAMES.delivery,
    async (job) =>
      runWithContext({ jobId: `delivery:${job.id}` }, () => attemptDelivery(job.data.deliveryId)),
    {
      connection: createRedis('delivery-worker'),
      prefix: config.queuePrefix,
      concurrency: config.webhooks.workerConcurrency,
    },
  );
  worker.on('error', (err) => logger.error({ err }, 'delivery worker error'));
  return worker;
}
