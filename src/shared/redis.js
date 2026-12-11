import { Redis } from 'ioredis';
import { config } from './config.js';
import { logger } from './logger.js';

const connections = new Set();

/**
 * A new ioredis connection. BullMQ needs maxRetriesPerRequest: null on worker connections.
 * @param {string} name
 */
export function createRedis(name) {
  const connection = new Redis(config.redisUrl, {
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
    connectionName: `ua:${name}`,
  });
  connection.on('error', (err) => logger.error({ err, redis: name }, 'redis connection error'));
  connections.add(connection);
  return connection;
}

let shared;

/** Connection shared by rate limiting, readiness checks and queue producers. */
export function getRedis() {
  shared ??= createRedis('shared');
  return shared;
}

export async function pingRedis() {
  const reply = await getRedis().ping();
  if (reply !== 'PONG') throw new Error(`Unexpected PING reply: ${reply}`);
}

export async function closeRedis() {
  await Promise.allSettled([...connections].map((connection) => connection.quit()));
  connections.clear();
  shared = undefined;
}
