/**
 * Search benchmark: GET /v1/availability for 50 hotels x 14 nights over real HTTP, after
 * `npm run db:seed-volume`. The API runs as its own process (`src/server.js` on BENCH_PORT,
 * default 3999), so the client's work does not count against the server.
 *
 *   npm run bench:search [-- --requests 300 --concurrency 4 --hotels 50 --nights 14 --explain]
 *
 * Prints p50/p95/p99 latency. Target: p95 < 300 ms. With --explain, prints EXPLAIN ANALYZE
 * for the three ARI queries of one search.
 */
import { spawn } from 'node:child_process';
import { parseArgs } from 'node:util';
import { config } from '../src/shared/config.js';
import { prisma, disconnectDb } from '../src/shared/db.js';
import { closeRedis } from '../src/shared/redis.js';
import { closeQueues } from '../src/shared/queue.js';
import { addDays, todayIn } from '../src/shared/dates.js';
import * as access from '../src/modules/access/index.js';
import * as catalog from '../src/modules/catalog/index.js';
import * as partners from '../src/modules/partners/index.js';

const ACTOR = 'system:bench';
const { values: args } = parseArgs({
  options: {
    requests: { type: 'string', default: '300' },
    concurrency: { type: 'string', default: '4' },
    hotels: { type: 'string', default: '50' },
    nights: { type: 'string', default: '14' },
    explain: { type: 'boolean', default: false },
  },
});
const REQUESTS = Number(args.requests);
const CONCURRENCY = Number(args.concurrency);
const HOTELS = Number(args.hotels);
const NIGHTS = Number(args.nights);

async function benchPartnerKey() {
  const name = 'Bench Partner';
  let partner = await partners.findPartnerByName(name);
  if (!partner) {
    ({ partner } = await partners.createPartner(
      {
        name,
        legalName: 'Bench Partner LLC',
        taxId: 'BENCH',
        billingEmail: 'bench@partner.example',
        webhookUrl: 'http://localhost:9/bench',
      },
      { actor: ACTOR },
    ));
  }
  await access.revokeKeysOfOwner('partner', partner.id, { actor: ACTOR });
  const { apiKey } = await access.issueApiKey(
    {
      ownerType: 'partner',
      ownerId: partner.id,
      environment: config.isProduction ? 'live' : 'test',
    },
    { actor: ACTOR },
  );
  return apiKey;
}

async function volumeHotelIds() {
  const ids = [];
  let cursor;
  do {
    const page = await catalog.listVisibleProperties({ limit: 100, cursor });
    ids.push(...page.data.filter((p) => p.name.startsWith('Volume Hotel')).map((p) => p.id));
    cursor = page.nextCursor ?? undefined;
  } while (cursor && ids.length < HOTELS);
  return ids.slice(0, HOTELS);
}

const percentile = (sorted, p) =>
  sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];

async function explain(propertyIds, checkIn, checkOut) {
  const products = await catalog.listSellableProducts(propertyIds);
  const roomTypeIds = products.flatMap((p) => p.roomTypes.map((rt) => rt.id));
  const queries = {
    availability: prisma.$queryRaw`EXPLAIN (ANALYZE, BUFFERS)
      SELECT room_type_id, date::text, count, updated_at FROM availability
      WHERE room_type_id = ANY(${roomTypeIds}::text[]) AND date >= ${checkIn}::date AND date < ${checkOut}::date`,
    rates: prisma.$queryRaw`EXPLAIN (ANALYZE, BUFFERS)
      SELECT room_type_id, rate_plan_id, date::text, amount::text, updated_at FROM rates
      WHERE room_type_id = ANY(${roomTypeIds}::text[]) AND adults = 2
        AND date >= ${checkIn}::date AND date < ${checkOut}::date`,
    restrictions: prisma.$queryRaw`EXPLAIN (ANALYZE, BUFFERS)
      SELECT * FROM restrictions
      WHERE room_type_id = ANY(${roomTypeIds}::text[]) AND date >= ${checkIn}::date AND date <= ${checkOut}::date`,
  };
  for (const [name, query] of Object.entries(queries)) {
    console.log(`\nEXPLAIN ANALYZE ${name} (${roomTypeIds.length} room types, ${NIGHTS} nights)`);
    for (const row of await query) console.log(`  ${row['QUERY PLAN']}`);
  }
}

async function main() {
  const propertyIds = await volumeHotelIds();
  if (propertyIds.length < HOTELS) {
    throw new Error(
      `Only ${propertyIds.length} volume hotels are visible; run npm run db:seed-volume`,
    );
  }
  const apiKey = await benchPartnerKey();
  const port = Number(process.env.BENCH_PORT ?? 3999);
  const base = `http://127.0.0.1:${port}/v1`;
  const server = spawn(process.execPath, ['src/server.js'], {
    // Benchmark traffic is far above the per-key limit; this server instance lifts it.
    env: {
      ...process.env,
      PORT: String(port),
      METRICS_PORT: '0',
      LOG_LEVEL: 'warn',
      RATE_LIMIT_PARTNER_PER_MIN: '1000000',
    },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  try {
    await waitForReady(base);
    await run(base, propertyIds, apiKey);
  } finally {
    server.kill('SIGTERM');
    await new Promise((resolve) => server.once('exit', resolve));
  }
}

async function waitForReady(base) {
  for (let i = 0; i < 100; i += 1) {
    try {
      if ((await fetch(`${base}/ready`)).ok) return;
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error('API did not become ready');
}

async function run(base, propertyIds, apiKey) {
  const today = todayIn('Asia/Tbilisi');
  const stay = (n) => {
    const checkIn = addDays(today, 1 + ((n * 37) % (365 - NIGHTS - 2)));
    return { checkIn, checkOut: addDays(checkIn, NIGHTS) };
  };
  async function once(n) {
    const { checkIn, checkOut } = stay(n);
    const query = new URLSearchParams({
      propertyIds: propertyIds.join(','),
      checkIn,
      checkOut,
      adults: '2',
    });
    const started = performance.now();
    const response = await fetch(`${base}/availability?${query}`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    const body = await response.json();
    const ms = performance.now() - started;
    if (response.status !== 200)
      throw new Error(`search failed: ${response.status} ${JSON.stringify(body)}`);
    return { ms, offers: body.properties.reduce((total, p) => total + p.offers.length, 0) };
  }

  for (let i = 0; i < 20; i += 1) await once(1000 + i); // warm-up

  const timings = [];
  let offers = 0;
  let next = 0;
  const started = performance.now();
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (next < REQUESTS) {
        const result = await once(next++);
        timings.push(result.ms);
        offers += result.offers;
      }
    }),
  );
  const wall = (performance.now() - started) / 1000;
  timings.sort((a, b) => a - b);
  const fmt = (ms) => `${ms.toFixed(1)} ms`;
  console.log(
    `search: ${HOTELS} hotels x ${NIGHTS} nights, ${REQUESTS} requests, concurrency ${CONCURRENCY}`,
  );
  console.log(
    `  p50 ${fmt(percentile(timings, 50))}  p95 ${fmt(percentile(timings, 95))}  ` +
      `p99 ${fmt(percentile(timings, 99))}  max ${fmt(timings[timings.length - 1])}`,
  );
  console.log(
    `  ${(REQUESTS / wall).toFixed(1)} requests/s, ${(offers / REQUESTS).toFixed(0)} offers per response`,
  );
  if (args.explain) await explain(propertyIds, stay(0).checkIn, stay(0).checkOut);
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeQueues();
    await disconnectDb();
    await closeRedis();
  });
