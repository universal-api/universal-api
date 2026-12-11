/**
 * Volume seed for performance work: 200 active hotels x 10 room types x 3 rate plans x 365
 * days of ARI (about 10 million rows with every adult count), all through the production
 * code paths: product sync through `mapping`, ARI through the inbound message pipeline.
 *
 *   npm run db:seed-volume [-- --hotels 200 --days 365 --concurrency 8]
 *
 * Re-running skips hotels that already have a long enough horizon. Never run it against a
 * production database: it refuses when APP_ENV=production.
 */
import { parseArgs } from 'node:util';
import { config } from '../src/shared/config.js';
import { disconnectDb } from '../src/shared/db.js';
import { closeRedis } from '../src/shared/redis.js';
import { closeQueues } from '../src/shared/queue.js';
import { addDays, todayIn } from '../src/shared/dates.js';
import * as catalog from '../src/modules/catalog/index.js';
import * as mapping from '../src/modules/mapping/index.js';
import * as sync from '../src/modules/sync/index.js';

const ACTOR = 'system:seed-volume';
const PROVIDER = {
  name: 'Volume CM',
  code: 'volume-cm',
  webhookUrl: 'http://localhost:9/volume-cm',
};
const CITIES = ['Tbilisi', 'Batumi', 'Kutaisi', 'Gudauri', 'Sighnaghi', 'Borjomi', 'Mestia'];
const MEAL_PLANS = ['RO', 'BB', 'HB'];

const { values: args } = parseArgs({
  options: {
    hotels: { type: 'string', default: '200' },
    days: { type: 'string', default: '365' },
    concurrency: { type: 'string', default: '8' },
  },
});
const HOTELS = Number(args.hotels);
const DAYS = Number(args.days);
const CONCURRENCY = Number(args.concurrency);

const code = (i) => `VOL-${String(i + 1).padStart(4, '0')}`;

function product(i) {
  const roomTypes = Array.from({ length: 10 }, (_, r) => ({
    roomTypeCode: `RT${r + 1}`,
    name: `Room type ${r + 1}`,
    maxAdults: r < 7 ? 2 : 3,
    maxChildren: 1,
    maxOccupancy: r < 7 ? 3 : 4,
  }));
  const ratePlans = MEAL_PLANS.map((mealPlan, p) => ({
    ratePlanCode: `RP-${mealPlan}`,
    name: `${mealPlan} rate`,
    mealPlan,
    currency: 'USD',
    roomTypeCodes: roomTypes.map((rt) => rt.roomTypeCode),
    cancellationPolicy:
      p === 0
        ? { freeUntilDaysBefore: null, penalty: { type: 'percent', value: 100 } }
        : { freeUntilDaysBefore: 2 + p, penalty: { type: 'nights', value: 1 } },
  }));
  return {
    property: {
      name: `Volume Hotel ${i + 1}`,
      countryCode: 'GE',
      city: CITIES[i % CITIES.length],
      currency: 'USD',
      timezone: 'Asia/Tbilisi',
      starRating: 2 + (i % 4),
    },
    roomTypes,
    ratePlans,
  };
}

/** One message per hotel: monthly price bands, one availability range per room type. */
function ariMessage(i, hotel, from) {
  const to = addDays(from, DAYS - 1);
  const months = [];
  for (let start = from; start <= to;) {
    const end = addDays(start, 29) < to ? addDays(start, 29) : to;
    months.push([start, end]);
    start = addDays(end, 1);
  }
  const availability = hotel.roomTypes.map((rt, r) => ({
    roomTypeCode: rt.roomTypeCode,
    dateFrom: from,
    dateTo: to,
    count: 3 + ((i + r) % 8),
  }));
  const rates = [];
  const restrictions = [];
  hotel.roomTypes.forEach((rt, r) => {
    hotel.ratePlans.forEach((rp, p) => {
      months.forEach(([dateFrom, dateTo], m) => {
        const base = 50 + 10 * r + 15 * p + ((i * 7 + m * 3) % 40);
        const prices = [];
        for (let adults = 1; adults <= rt.maxAdults; adults += 1) {
          prices.push({ adults, amount: `${base + 12 * (adults - 1)}.00` });
        }
        rates.push({
          roomTypeCode: rt.roomTypeCode,
          ratePlanCode: rp.ratePlanCode,
          dateFrom,
          dateTo,
          prices,
        });
      });
      restrictions.push({
        roomTypeCode: rt.roomTypeCode,
        ratePlanCode: rp.ratePlanCode,
        dateFrom: from,
        dateTo: to,
        closed: false,
        closedToArrival: false,
        closedToDeparture: false,
        minStay: p === 0 ? 2 : null,
        maxStay: null,
      });
    });
  });
  return {
    messageId: `seed-volume-${code(i)}-${from}-${DAYS}`,
    sentAt: new Date().toISOString(),
    availability,
    rates,
    restrictions,
  };
}

async function ensureProvider() {
  const existing = await mapping.findProviderByCode(PROVIDER.code);
  if (existing) return existing;
  const { provider } = await mapping.createProvider(PROVIDER, { actor: ACTOR });
  return provider;
}

async function seedHotel(providerId, i, from) {
  const propertyCode = code(i);
  const hotel = product(i);
  const sync0 = await mapping.upsertProperty(providerId, propertyCode, hotel.property);
  const status = await mapping.getPropertySyncStatus(providerId, propertyCode);
  if (status.horizonDate && status.horizonDate >= addDays(from, DAYS - 1)) {
    return { propertyCode, skipped: true };
  }
  await mapping.replaceRoomTypes(providerId, propertyCode, hotel.roomTypes);
  await mapping.replaceRatePlans(providerId, propertyCode, hotel.ratePlans);

  const { duplicate, message } = await sync.receiveAriMessage(
    providerId,
    propertyCode,
    ariMessage(i, hotel, from),
  );
  if (!duplicate) {
    const result = await sync.processMessage(message.id);
    if (result === 'failed') throw new Error(`ARI for ${propertyCode} failed`);
  }
  if (sync0.propertyStatus !== 'active') {
    await catalog.setPropertyStatus(sync0.propertyId, 'active', { actor: ACTOR });
  }
  return { propertyCode, skipped: false };
}

async function main() {
  if (config.isProduction) throw new Error('seed-volume refuses to run with APP_ENV=production');
  const started = performance.now();
  const provider = await ensureProvider();
  const from = todayIn('Asia/Tbilisi');

  let next = 0;
  let done = 0;
  let skipped = 0;
  async function lane() {
    while (next < HOTELS) {
      const i = next++;
      const result = await seedHotel(provider.id, i, from);
      done += 1;
      if (result.skipped) skipped += 1;
      if (done % 20 === 0 || done === HOTELS) {
        const seconds = ((performance.now() - started) / 1000).toFixed(0);
        console.log(`${done}/${HOTELS} hotels (${skipped} already seeded), ${seconds} s`);
      }
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, lane));
  console.log(
    `volume seed done: ${HOTELS} hotels x 10 room types x 3 rate plans x ${DAYS} days ` +
      `in ${((performance.now() - started) / 1000).toFixed(1)} s`,
  );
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
