/**
 * Mock channel manager (port 4001). Control API:
 *   GET  /health, GET /state
 *   GET  /control/hotels       hotels with their room type and rate plan codes
 *   POST /control/sync         { propertyCodes? }   product sync + full ARI load
 *   POST /control/load         { propertyCode, days? }
 *   POST /control/update       { propertyCode, roomTypeCode, ratePlanCode?, dateFrom, dateTo?,
 *                                count?, prices?, restrictions? }
 *   POST /control/chaos/:mode  duplicate | out_of_order | unknown_code | burst {hotels, days}
 *                              | concurrent_updates | webhook_down | webhook_up | pull
 *   PUT  /control/ack-mode     { mode: confirm|reject|never, delayMs? }
 *   GET  /control/bookings     received bookings, acks and webhooks
 *   POST /control/ack          { bookingId, type?: create|cancel, result: confirm|reject, reason? }
 *   POST /webhooks             signed booking.created / booking.cancelled / resync.requested
 *
 * Env: UA_BASE_URL, MOCK_CM_API_KEY, MOCK_CM_WEBHOOK_SECRET, PORT, MOCK_CM_AUTO_SYNC,
 * MOCK_CM_DAYS, MOCK_CM_MAX_ITEMS_PER_MESSAGE (500), MOCK_CM_ACK_MODE (confirm),
 * MOCK_CM_ACK_DELAY_MS (0), MOCK_CM_UPDATE_INTERVAL_MS (0 = off), MOCK_CM_PULL_INTERVAL_MS (0 = off).
 */
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createClient } from './lib/client.js';
import { createSimulator } from './lib/simulator.js';
import { createBookingDesk } from './lib/bookings.js';
import { router, parseJson } from './lib/http.js';

export function log(msg, fields = {}) {
  process.stdout.write(
    `${JSON.stringify({ time: new Date().toISOString(), app: 'mock-cm', msg, ...fields })}\n`,
  );
}

export function loadHotels(
  path = fileURLToPath(new URL('./fixtures/hotels.json', import.meta.url)),
) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

/**
 * Build the control/webhook routes around a simulator. Extra routes and chaos modes (the
 * booking desk's) are merged in.
 * @param {ReturnType<typeof createSimulator>} simulator
 * @param {Record<string, Function>} [extraRoutes]
 * @param {Record<string, Function>} [extraChaos]
 */
export function createRoutes(simulator, extraRoutes = {}, extraChaos = {}) {
  return {
    'GET /health': async () => [200, { status: 'ok' }],
    'GET /state': async () => [200, simulator.state()],
    'GET /control/hotels': async () => [200, { hotels: simulator.catalog() }],
    'POST /control/sync': async (_req, raw) => {
      const { propertyCodes } = parseJson(raw);
      return [200, { results: await simulator.syncAll(propertyCodes) }];
    },
    'POST /control/load': async (_req, raw) => {
      const { propertyCode, days } = parseJson(raw);
      return [200, await simulator.loadAri(propertyCode, { days })];
    },
    'POST /control/update': async (_req, raw) => [200, await simulator.update(parseJson(raw))],
    'POST /control/chaos/:mode': async (req, raw) => {
      const { mode } = req.params;
      if (Object.hasOwn(extraChaos, mode)) return [200, await extraChaos[mode](parseJson(raw))];
      return [200, await simulator.chaos(mode, parseJson(raw))];
    },
    ...extraRoutes,
  };
}

/** @param {{ simulator: ReturnType<typeof createSimulator>, desk?: object, port: number }} options */
export function startServer({ simulator, desk, port }) {
  const server = createServer(router(createRoutes(simulator, desk?.routes, desk?.chaos), log));
  return new Promise((resolve) => server.listen(port, () => resolve(server)));
}

async function waitForApi(baseUrl) {
  for (let i = 0; i < 120; i += 1) {
    try {
      const response = await fetch(`${baseUrl}/ready`);
      if (response.ok) return;
    } catch {
      // not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`Universal API at ${baseUrl} is not ready`);
}

async function main() {
  const baseUrl = process.env.UA_BASE_URL ?? 'http://localhost:3000/v1';
  const apiKey = process.env.MOCK_CM_API_KEY;
  if (!apiKey) {
    console.error('MOCK_CM_API_KEY is required (run npm run db:seed; it writes .env.sim)');
    process.exit(1);
  }
  const client = createClient({ baseUrl, apiKey });
  const simulator = createSimulator({
    client,
    hotels: loadHotels(process.env.MOCK_CM_FIXTURES),
    days: Number(process.env.MOCK_CM_DAYS ?? 365),
    maxItemsPerMessage: Number(process.env.MOCK_CM_MAX_ITEMS_PER_MESSAGE ?? 500),
    log,
  });
  const desk = createBookingDesk({
    client,
    simulator,
    webhookSecret: process.env.MOCK_CM_WEBHOOK_SECRET ?? '',
    log,
    ackMode: process.env.MOCK_CM_ACK_MODE ?? 'confirm',
    ackDelayMs: Number(process.env.MOCK_CM_ACK_DELAY_MS ?? 0),
    pullIntervalMs: Number(process.env.MOCK_CM_PULL_INTERVAL_MS ?? 0),
  });
  const port = Number(process.env.PORT ?? 4001);
  const server = await startServer({ simulator, desk, port });
  log('mock-cm listening', { port, baseUrl });

  if (process.env.MOCK_CM_AUTO_SYNC === 'true') {
    await waitForApi(baseUrl);
    const results = await simulator.syncAll();
    log('initial sync done', { hotels: results.length });
  }

  const updateEvery = Number(process.env.MOCK_CM_UPDATE_INTERVAL_MS ?? 0);
  const updates =
    updateEvery > 0
      ? setInterval(() => {
          simulator
            .randomUpdate()
            .catch((err) => log('random update failed', { error: err.message }));
        }, updateEvery)
      : null;

  const stop = () => {
    if (updates) clearInterval(updates);
    desk.stop();
    server.close(() => process.exit(0));
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err) => {
    log('mock-cm failed', { error: err.message, details: err.body });
    process.exit(1);
  });
}
