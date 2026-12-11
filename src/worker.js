import { Worker } from 'bullmq';
import { config } from './shared/config.js';
import { logger } from './shared/logger.js';
import { disconnectDb } from './shared/db.js';
import { closeRedis, createRedis } from './shared/redis.js';
import { QUEUE_NAMES, closeQueues, getQueue } from './shared/queue.js';
import { runWithContext } from './shared/context.js';
import { startMetricsServer } from './shared/metrics.js';
import { initSentry, flushSentry, captureException } from './shared/sentry.js';
import { onShutdown } from './shared/shutdown.js';
import * as bookings from './modules/bookings/index.js';
import * as delivery from './modules/delivery/index.js';
import * as mapping from './modules/mapping/index.js';
import * as sync from './modules/sync/index.js';

initSentry('worker');

/**
 * Scheduled checks, run as BullMQ job schedulers so only one worker runs each tick.
 * Each entry: job name, interval, handler.
 */
const SCHEDULES = [
  { name: 'ari-sweep', everyMs: 30_000, run: () => sync.sweepPendingMessages() },
  { name: 'connection-health', everyMs: 3600_000, run: () => mapping.checkConnectionHealth() },
  { name: 'delivery-sweep', everyMs: 30_000, run: () => delivery.sweepDueDeliveries() },
  { name: 'ack-timeouts', everyMs: 5 * 60_000, run: () => bookings.checkAckTimeouts() },
  { name: 'idempotency-purge', everyMs: 24 * 3600_000, run: () => bookings.purgeIdempotencyKeys() },
];

async function startMaintenance() {
  const queue = getQueue(QUEUE_NAMES.maintenance);
  for (const schedule of SCHEDULES) {
    await queue.upsertJobScheduler(
      schedule.name,
      { every: schedule.everyMs },
      { name: schedule.name, opts: { removeOnComplete: 100, removeOnFail: 100 } },
    );
  }
  const handlers = new Map(SCHEDULES.map((schedule) => [schedule.name, schedule.run]));
  const worker = new Worker(
    QUEUE_NAMES.maintenance,
    async (job) => {
      const handler = handlers.get(job.name);
      if (!handler) return null;
      return runWithContext({ jobId: `maintenance:${job.name}` }, handler);
    },
    { connection: createRedis('maintenance-worker'), prefix: config.queuePrefix, concurrency: 1 },
  );
  worker.on('failed', (job, err) => {
    logger.error({ err, job: job?.name }, 'scheduled job failed');
    captureException(err, { job: job?.name });
  });
  return worker;
}

const workers = [sync.startAriWorker(), delivery.startDeliveryWorker(), await startMaintenance()];
const metricsServer = startMetricsServer(config.workerMetricsPort);
logger.info({ workers: workers.length }, 'worker started');

onShutdown('worker', [
  // Stop taking new jobs and wait for the running ones.
  { name: 'workers', run: () => Promise.all(workers.map((worker) => worker.close())) },
  {
    name: 'metrics',
    run: () => metricsServer && new Promise((r) => metricsServer.close(() => r())),
  },
  { name: 'queues', run: closeQueues },
  { name: 'database', run: disconnectDb },
  { name: 'redis', run: closeRedis },
  { name: 'sentry', run: flushSentry },
]);
