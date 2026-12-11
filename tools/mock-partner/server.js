/**
 * Mock partners A and B (port 4002).
 *   POST /webhooks/a, /webhooks/b   signed booking events (signature checked, deliveries deduped)
 *   GET  /health, GET /events?partner=a|b
 *   POST /scenarios/<name>          run a scenario: happy, retry-same-key, price-changed,
 *                                   reject, race, isolation; POST /scenarios/all runs them all
 */
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { createPartnerClient } from './lib/client.js';
import { createScenarioRunner, SCENARIOS } from './lib/scenarios.js';
import { verifySignature } from './lib/signature.js';
import { parseJson, router } from './lib/http.js';

export function log(msg, fields = {}) {
  process.stdout.write(
    `${JSON.stringify({ time: new Date().toISOString(), app: 'mock-partner', msg, ...fields })}\n`,
  );
}

/**
 * @param {{ baseUrl: string, partners: Record<'a' | 'b', { apiKey: string, webhookSecret: string }>,
 *   mockCmUrl?: string, log?: Function, waitTimeoutMs?: number }} options
 */
export function createPartnerSimulator({
  baseUrl,
  partners,
  mockCmUrl,
  log: logFn = log,
  waitTimeoutMs,
}) {
  const received = { a: [], b: [] };
  const seen = new Set();
  const clients = {
    a: createPartnerClient({ baseUrl, apiKey: partners.a.apiKey }),
    b: createPartnerClient({ baseUrl, apiKey: partners.b.apiKey }),
  };
  const runner = createScenarioRunner({
    partners: clients,
    events: (name) => received[name],
    mockCmUrl,
    log: logFn,
    waitTimeoutMs,
  });

  const webhook = (name) => async (req, raw) => {
    const check = verifySignature(partners[name].webhookSecret, req.headers['x-ua-signature'], raw);
    if (!check.ok) {
      logFn('webhook refused', { partner: name, reason: check.reason });
      return [401, { error: check.reason }];
    }
    const deliveryId = req.headers['x-ua-delivery-id'];
    if (seen.has(deliveryId)) return [200, { duplicate: true }];
    seen.add(deliveryId);
    received[name].push({
      deliveryId,
      event: req.headers['x-ua-event'],
      body: parseJson(raw),
      at: new Date().toISOString(),
    });
    return [200, { received: true }];
  };

  const routes = {
    'GET /health': async () => [200, { status: 'ok' }],
    'GET /events': async (req) => {
      const partner = new URL(req.url, 'http://x').searchParams.get('partner') ?? 'a';
      return [200, { partner, events: received[partner] ?? [] }];
    },
    'POST /webhooks/a': webhook('a'),
    'POST /webhooks/b': webhook('b'),
    'POST /scenarios/all': async () => {
      const results = [];
      for (const name of SCENARIOS) results.push(await runner.run(name));
      return [200, { passed: results.every((r) => r.passed), results }];
    },
  };
  for (const name of SCENARIOS) {
    routes[`POST /scenarios/${name}`] = async () => {
      const report = await runner.run(name);
      return [report.passed ? 200 : 500, report];
    };
  }
  return { routes, run: runner.run, received, clients };
}

async function main() {
  const env = (name) => {
    const value = process.env[name];
    if (!value) {
      console.error(`${name} is required (run npm run db:seed; it writes .env.sim)`);
      process.exit(1);
    }
    return value;
  };
  const sim = createPartnerSimulator({
    baseUrl: process.env.UA_BASE_URL ?? 'http://localhost:3000/v1',
    partners: {
      a: { apiKey: env('PARTNER_A_API_KEY'), webhookSecret: env('PARTNER_A_WEBHOOK_SECRET') },
      b: { apiKey: env('PARTNER_B_API_KEY'), webhookSecret: env('PARTNER_B_WEBHOOK_SECRET') },
    },
    mockCmUrl: process.env.MOCK_CM_URL ?? 'http://localhost:4001',
  });
  const port = Number(process.env.PORT ?? 4002);
  const server = createServer(router(sim.routes, log));
  server.listen(port, () => log('mock-partner listening', { port }));
  const stop = () => server.close(() => process.exit(0));
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main();
}
