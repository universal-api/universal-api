import { config } from './shared/config.js';
import { logger } from './shared/logger.js';
import { disconnectDb } from './shared/db.js';
import { closeRedis } from './shared/redis.js';
import { closeQueues } from './shared/queue.js';
import { startMetricsServer } from './shared/metrics.js';
import { initSentry, flushSentry } from './shared/sentry.js';
import { onShutdown } from './shared/shutdown.js';

initSentry('worker');

const workers = [];
const metricsServer = startMetricsServer(config.metricsPort);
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
