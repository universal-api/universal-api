/**
 * End-to-end harness: the real API on an ephemeral port, the real ARI and delivery workers,
 * and the simulators talking to the API over HTTP with keys issued the normal way. Webhooks
 * travel over HTTP too, signed with the secrets the API generated.
 */
import { createServer } from 'node:http';
import { createApp } from '../../src/app.js';
import { disconnectDb } from '../../src/shared/db.js';
import { closeRedis } from '../../src/shared/redis.js';
import { QUEUE_NAMES, closeQueues, getQueue } from '../../src/shared/queue.js';
import * as sync from '../../src/modules/sync/index.js';
import * as delivery from '../../src/modules/delivery/index.js';
import { createClient } from '../../tools/mock-cm/lib/client.js';
import { createSimulator } from '../../tools/mock-cm/lib/simulator.js';
import { createBookingDesk } from '../../tools/mock-cm/lib/bookings.js';
import { createRoutes, loadHotels } from '../../tools/mock-cm/server.js';
import { router } from '../../tools/mock-cm/lib/http.js';
import { createPartnerSimulator } from '../../tools/mock-partner/server.js';
import { router as partnerRouter } from '../../tools/mock-partner/lib/http.js';
import { resetDatabase } from '../integration/helpers.js';
import { createPartnerWithKey, createProviderWithKey } from '../integration/fixtures.js';

const quiet = () => {};

/** An HTTP server whose handler is set after it listens (its URL is needed first). */
async function lateServer() {
  let handler = (_req, res) => {
    res.writeHead(503);
    res.end();
  };
  const server = createServer((req, res) => handler(req, res));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    server,
    url: `http://127.0.0.1:${server.address().port}`,
    setHandler: (next) => {
      handler = next;
    },
  };
}

const close = (server) => new Promise((resolve) => server.close(resolve));

export async function startHarness({ days = 365, bookings = false } = {}) {
  await resetDatabase();
  for (const name of Object.values(QUEUE_NAMES)) await getQueue(name).obliterate({ force: true });

  const api = createServer(createApp());
  await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${api.address().port}/v1`;
  const workers = [sync.startAriWorker(), delivery.startDeliveryWorker()];

  const cmServer = await lateServer();
  const cm = await createProviderWithKey({
    name: 'Mock CM',
    code: 'mock-cm',
    webhookUrl: `${cmServer.url}/webhooks`,
  });
  const hotels = loadHotels();
  const client = createClient({ baseUrl, apiKey: cm.apiKey });
  const simulator = createSimulator({ client, hotels, days });
  const desk = createBookingDesk({
    client,
    simulator,
    webhookSecret: cm.webhookSecret,
    log: quiet,
  });
  cmServer.setHandler(router(createRoutes(simulator, desk.routes), quiet));

  let partnerSim = null;
  let partnerServer = null;
  let partnerKeys = null;
  if (bookings) {
    partnerServer = await lateServer();
    const a = await createPartnerWithKey({
      name: 'Mock Partner A',
      webhookUrl: `${partnerServer.url}/webhooks/a`,
    });
    const b = await createPartnerWithKey({
      name: 'Mock Partner B',
      webhookUrl: `${partnerServer.url}/webhooks/b`,
    });
    partnerKeys = { a, b };
    partnerSim = createPartnerSimulator({
      baseUrl,
      partners: {
        a: { apiKey: a.apiKey, webhookSecret: a.webhookSecret },
        b: { apiKey: b.apiKey, webhookSecret: b.webhookSecret },
      },
      mockCmUrl: cmServer.url,
      log: quiet,
      waitTimeoutMs: 30_000,
    });
    partnerServer.setHandler(partnerRouter(partnerSim.routes, quiet));
  }

  return {
    baseUrl,
    cm,
    cmUrl: cmServer.url,
    hotels,
    client,
    simulator,
    desk,
    partners: partnerKeys,
    partnerSim,
    partnerUrl: partnerServer?.url ?? null,
    async stop() {
      desk.stop();
      await desk.idle();
      await Promise.all(workers.map((worker) => worker.close()));
      await close(api);
      await close(cmServer.server);
      if (partnerServer) await close(partnerServer.server);
      await closeQueues();
      await disconnectDb();
      await closeRedis();
    },
  };
}
