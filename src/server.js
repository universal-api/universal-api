import { createApp } from './app.js';
import { config } from './shared/config.js';
import { logger } from './shared/logger.js';
import { disconnectDb } from './shared/db.js';
import { closeRedis } from './shared/redis.js';
import { closeQueues } from './shared/queue.js';
import { startMetricsServer } from './shared/metrics.js';
import { initSentry, flushSentry } from './shared/sentry.js';
import { onShutdown } from './shared/shutdown.js';

initSentry('api');

const app = createApp();
const server = app.listen(config.port, () => {
  logger.info({ port: config.port, appEnv: config.appEnv }, 'api listening');
});
// Slightly above typical proxy idle timeouts, so the proxy closes idle sockets first.
server.keepAliveTimeout = 65_000;

const metricsServer = startMetricsServer(config.metricsPort);

onShutdown('api', [
  // Stop accepting connections; in-flight requests finish before close resolves.
  { name: 'http', run: () => new Promise((resolve) => server.close(() => resolve())) },
  {
    name: 'metrics',
    run: () => metricsServer && new Promise((r) => metricsServer.close(() => r())),
  },
  { name: 'queues', run: closeQueues },
  { name: 'database', run: disconnectDb },
  { name: 'redis', run: closeRedis },
  { name: 'sentry', run: flushSentry },
]);
