/**
 * Target: a 365-day load for 10 room types x 3 rate plans is processed in under 10 s,
 * measured from the first push to the last message processed, through HTTP and the worker.
 */
import { afterAll, beforeAll, expect, it } from 'vitest';
import { prisma } from '../../src/shared/db.js';
import { createSimulator } from '../../tools/mock-cm/lib/simulator.js';
import { startHarness } from './harness.js';

const BIG_HOTEL = {
  propertyCode: 'HOTEL-BIG',
  name: 'Big Test Hotel',
  countryCode: 'GE',
  city: 'Tbilisi',
  currency: 'USD',
  timezone: 'Asia/Tbilisi',
  roomTypes: Array.from({ length: 10 }, (_, i) => ({
    roomTypeCode: `RT-${i + 1}`,
    name: `Room type ${i + 1}`,
    maxAdults: 2,
    maxChildren: 1,
    maxOccupancy: 3,
    sim: { inventory: 5 + i, basePrice: 60 + 10 * i },
  })),
  ratePlans: ['BB', 'HB', 'RO'].map((code, i) => ({
    ratePlanCode: code,
    name: `Plan ${code}`,
    mealPlan: code,
    currency: 'USD',
    roomTypeCodes: Array.from({ length: 10 }, (_, j) => `RT-${j + 1}`),
    cancellationPolicy: { freeUntilDaysBefore: 2, penalty: { type: 'nights', value: 1 } },
    sim: { priceFactor: 1 + 0.1 * i },
  })),
};

let h;

beforeAll(async () => {
  h = await startHarness();
});

afterAll(async () => {
  await h?.stop();
});

it('processes a 365-day load for 10 room types x 3 rate plans in under 10 s', async () => {
  const simulator = createSimulator({ client: h.client, hotels: [BIG_HOTEL] });
  await simulator.syncProduct(BIG_HOTEL.propertyCode);

  const started = performance.now();
  const load = await simulator.loadAri(BIG_HOTEL.propertyCode, { wait: false });
  const results = await Promise.all(load.messages.map((m) => simulator.waitFor(m.id)));
  const elapsedMs = Math.round(performance.now() - started);

  expect(results.every((r) => r.status === 'processed')).toBe(true);
  const rows = results.reduce((total, r) => total + r.appliedCount, 0);
  const [{ rates }] = await prisma.$queryRaw`SELECT count(*)::int AS rates FROM rates`;
  expect(rates).toBe(10 * 3 * 365 * 2);
  console.info(
    `ARI load: ${load.messages.length} messages, ${rows} rows, ${elapsedMs} ms end to end`,
  );
  expect(elapsedMs).toBeLessThan(10_000);
});
