import { logger } from './logger.js';

/**
 * Run the given steps once on SIGTERM or SIGINT, in order, then exit.
 * A second signal or a timeout forces the exit.
 * @param {string} processName
 * @param {Array<{ name: string, run: () => Promise<unknown> | unknown }>} steps
 * @param {number} [timeoutMs]
 */
export function onShutdown(processName, steps, timeoutMs = 30_000) {
  let stopping = false;

  const shutdown = async (signal) => {
    if (stopping) {
      logger.warn({ signal }, 'second signal, exiting now');
      process.exit(1);
    }
    stopping = true;
    logger.info({ signal, process: processName }, 'shutting down');
    const timer = setTimeout(() => {
      logger.error('shutdown timed out, exiting');
      process.exit(1);
    }, timeoutMs);
    timer.unref();

    for (const step of steps) {
      try {
        await step.run();
        logger.info({ step: step.name }, 'shutdown step done');
      } catch (err) {
        logger.error({ err, step: step.name }, 'shutdown step failed');
      }
    }
    process.exit(0);
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
