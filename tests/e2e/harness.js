/**
 * End-to-end harness: the real API on an ephemeral port, the real ARI worker, and the
 * simulators talking to the API over HTTP with keys issued the normal way.
 */
import { createServer } from 'node:http';
import { createApp } from '../../src/app.js';
import { disconnectDb } from '../../src/shared/db.js';
import { closeRedis } from '../../src/shared/redis.js';
import { QUEUE_NAMES, closeQueues, getQueue } from '../../src/shared/queue.js';
import * as sync from '../../src/modules/sync/index.js';
import { createClient } from '../../tools/mock-cm/lib/client.js';
import { createSimulator } from '../../tools/mock-cm/lib/simulator.js';
import { loadHotels } from '../../tools/mock-cm/server.js';
import { resetDatabase } from '../integration/helpers.js';
import { createProviderWithKey } from '../integration/fixtures.js';

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

export async function startHarness({ days = 365 } = {}) {
  await resetDatabase();
  for (const name of Object.values(QUEUE_NAMES)) await getQueue(name).obliterate({ force: true });

  const api = await listen(createServer(createApp()));
  const baseUrl = `http://127.0.0.1:${api.address().port}/v1`;
  const workers = [sync.startAriWorker()];

  const cm = await createProviderWithKey({ name: 'Mock CM', code: 'mock-cm' });
  const hotels = loadHotels();
  const client = createClient({ baseUrl, apiKey: cm.apiKey });
  const simulator = createSimulator({ client, hotels, days });

  return {
    baseUrl,
    cm,
    hotels,
    client,
    simulator,
    async stop() {
      await Promise.all(workers.map((worker) => worker.close()));
      await new Promise((resolve) => api.close(resolve));
      await closeQueues();
      await disconnectDb();
      await closeRedis();
    },
  };
}
