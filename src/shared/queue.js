import { Queue } from 'bullmq';
import { config } from './config.js';
import { getRedis } from './redis.js';

/**
 * Redis is transport only: PostgreSQL holds the truth and sweepers re-enqueue
 * anything a lost job would have dropped.
 */
export const QUEUE_NAMES = Object.freeze({
  ari: 'ari',
  delivery: 'delivery',
  maintenance: 'maintenance',
});

const queues = new Map();

/** @param {string} name */
export function getQueue(name) {
  if (!queues.has(name)) {
    queues.set(name, new Queue(name, { connection: getRedis(), prefix: config.queuePrefix }));
  }
  return queues.get(name);
}

export function allQueues() {
  return Object.values(QUEUE_NAMES).map(getQueue);
}

/**
 * Add a job whose id is a database row id. BullMQ ignores an add while a job with
 * the same id exists, which dedupes; a finished job is removed first so a retry runs.
 * @param {string} queueName
 * @param {string} jobName
 * @param {Record<string, unknown>} data
 * @param {string} jobId
 * @param {import('bullmq').JobsOptions} [options]
 * @returns {Promise<boolean>} false if a live job already existed
 */
export async function addUniqueJob(queueName, jobName, data, jobId, options = {}) {
  const queue = getQueue(queueName);
  const existing = await queue.getJob(jobId);
  if (existing) {
    const state = await existing.getState();
    if (state !== 'completed' && state !== 'failed' && state !== 'unknown') return false;
    await existing.remove().catch(() => {});
  }
  await queue.add(jobName, data, { ...options, jobId });
  return true;
}

export async function closeQueues() {
  await Promise.allSettled([...queues.values()].map((queue) => queue.close()));
  queues.clear();
}
