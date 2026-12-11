/**
 * Certification cases C01-C09 driven by the mock channel manager over real HTTP, with the
 * ARI worker processing messages from Redis.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { prisma } from '../../src/shared/db.js';
import { addDays, basePrice } from '../../tools/mock-cm/lib/data.js';
import { startHarness } from './harness.js';
import { createPartnerWithKey } from '../integration/fixtures.js';
import * as catalog from '../../src/modules/catalog/index.js';

let h;
let hotel;
let today;

const ROOM = 'STD-DBL';
const PLAN = 'BB-FLEX';

async function ids() {
  const connection = await prisma.connection.findFirst({
    where: { propertyCode: hotel.propertyCode },
    include: { externalRefs: true },
  });
  const ref = (entity, code) =>
    connection.externalRefs.find((r) => r.entityType === entity && r.code === code)?.internalId;
  return {
    propertyId: connection.propertyId,
    roomTypeId: ref('room_type', ROOM),
    ratePlanId: ref('rate_plan', PLAN),
  };
}

async function availability(date) {
  const { roomTypeId } = await ids();
  const [row] = await prisma.$queryRaw`
    SELECT count FROM availability WHERE room_type_id = ${roomTypeId} AND date = ${date}::date`;
  return row?.count;
}

async function rate(date, adults) {
  const { roomTypeId, ratePlanId } = await ids();
  const [row] = await prisma.$queryRaw`
    SELECT amount::text AS amount FROM rates WHERE room_type_id = ${roomTypeId}
      AND rate_plan_id = ${ratePlanId} AND date = ${date}::date AND adults = ${adults}`;
  return row?.amount;
}

async function restriction(date) {
  const { roomTypeId, ratePlanId } = await ids();
  const [row] = await prisma.$queryRaw`
    SELECT closed, closed_to_arrival AS cta, min_stay AS "minStay", max_stay AS "maxStay"
    FROM restrictions WHERE room_type_id = ${roomTypeId} AND rate_plan_id = ${ratePlanId}
      AND date = ${date}::date`;
  return row;
}

beforeAll(async () => {
  h = await startHarness();
  hotel = h.hotels[0];
  today = (await import('../../tools/mock-cm/lib/data.js')).todayIn(hotel.timezone);
});

afterAll(async () => {
  await h?.stop();
});

describe('mock-cm against the Universal API', () => {
  it('C01 product sync creates the property, room types and rate plans', async () => {
    const result = await h.simulator.syncProduct(hotel.propertyCode);
    expect(result.property).toMatchObject({
      propertyStatus: 'pending',
      connectionStatus: 'active',
    });
    expect(result.roomTypes.roomTypes).toHaveLength(hotel.roomTypes.length);
    expect(result.ratePlans.ratePlans).toHaveLength(hotel.ratePlans.length);
  });

  it('C02 full 365-day load is processed and sets the horizon', async () => {
    const started = Date.now();
    const load = await h.simulator.loadAri(hotel.propertyCode);
    const elapsed = Date.now() - started;
    expect(load.messages.every((m) => m.result.status === 'processed')).toBe(true);
    expect(load.messages.every((m) => m.result.skippedCount === 0)).toBe(true);

    const { roomTypeId } = await ids();
    const [{ count }] = await prisma.$queryRaw`
      SELECT count(*)::int AS count FROM availability WHERE room_type_id = ${roomTypeId}`;
    expect(count).toBe(365);
    const status = await h.client.status(hotel.propertyCode);
    expect(status.body.horizonDate).toBe(addDays(today, 364));
    console.info(`C02: 365-day load of ${hotel.propertyCode} processed in ${elapsed} ms`);
  });

  it('C03 a single-date price change touches only that date', async () => {
    const date = addDays(today, 30);
    const roomType = hotel.roomTypes.find((rt) => rt.roomTypeCode === ROOM);
    const ratePlan = hotel.ratePlans.find((rp) => rp.ratePlanCode === PLAN);
    await h.simulator.update({
      propertyCode: hotel.propertyCode,
      roomTypeCode: ROOM,
      ratePlanCode: PLAN,
      dateFrom: date,
      prices: [{ adults: 2, amount: '333.00' }],
    });
    expect(await rate(date, 2)).toBe('333.00');
    expect(await rate(date, 1)).toBe(basePrice(hotel, roomType, ratePlan, date, 1));
    const nextDay = addDays(date, 1);
    expect(await rate(nextDay, 2)).toBe(basePrice(hotel, roomType, ratePlan, nextDay, 2));
  });

  it('C04 availability changes, including to zero', async () => {
    const date = addDays(today, 40);
    const before = await availability(addDays(date, 2));
    const result = await h.simulator.update({
      propertyCode: hotel.propertyCode,
      roomTypeCode: ROOM,
      dateFrom: date,
      dateTo: addDays(date, 1),
      count: 0,
    });
    expect(result.result).toMatchObject({ status: 'processed', appliedCount: 2 });
    expect(await availability(date)).toBe(0);
    expect(await availability(addDays(date, 1))).toBe(0);
    expect(await availability(addDays(date, 2))).toBe(before);
  });

  it('C05 restrictions: stop-sell and minimum stay', async () => {
    const date = addDays(today, 50);
    await h.simulator.update({
      propertyCode: hotel.propertyCode,
      roomTypeCode: ROOM,
      ratePlanCode: PLAN,
      dateFrom: date,
      dateTo: addDays(date, 2),
      restrictions: { closed: true, minStay: 3, maxStay: 10 },
    });
    expect(await restriction(date)).toEqual({ closed: true, cta: false, minStay: 3, maxStay: 10 });
  });

  it('C06 partial restriction updates keep omitted fields; null clears maxStay', async () => {
    const date = addDays(today, 51);
    await h.simulator.update({
      propertyCode: hotel.propertyCode,
      roomTypeCode: ROOM,
      ratePlanCode: PLAN,
      dateFrom: date,
      restrictions: { closed: false, maxStay: null },
    });
    expect(await restriction(date)).toEqual({
      closed: false,
      cta: false,
      minStay: 3,
      maxStay: null,
    });
    expect((await restriction(addDays(date, 1))).closed).toBe(true);
  });

  it('C07 a repeated messageId is applied once and answered with the first result', async () => {
    const result = await h.simulator.chaos('duplicate', {
      propertyCode: hotel.propertyCode,
      dateOffset: 60,
    });
    expect(result.first.result.status).toBe('processed');
    expect(result.duplicateStatus).toBe(200);
    expect(result.duplicate.id).toBe(result.first.id);
    expect(await availability(result.date)).toBe(3);
  });

  it('C08 an older message arriving late does not overwrite newer data', async () => {
    const result = await h.simulator.chaos('out_of_order', {
      propertyCode: hotel.propertyCode,
      dateOffset: 70,
    });
    expect(result.older.result).toMatchObject({
      status: 'processed',
      appliedCount: 0,
      skippedCount: 1,
    });
    expect(await availability(result.date)).toBe(result.expectedCount);
  });

  it('C09 unknown codes fail with mapping_error and no retry; a corrected message succeeds', async () => {
    const result = await h.simulator.chaos('unknown_code', {
      propertyCode: hotel.propertyCode,
      dateOffset: 80,
    });
    expect(result.bad.result.status).toBe('failed');
    expect(result.bad.result.error.code).toBe('mapping_error');
    expect(result.bad.result.error.details.unknownRoomTypeCodes).toEqual(['NOT-SYNCED']);
    const stored = await prisma.inboundMessage.findUnique({ where: { id: result.bad.id } });
    expect(stored.attempts).toBe(1);
    expect(result.fixed.result.status).toBe('processed');
    expect(await availability(result.date)).toBe(4);
  });

  it('applies concurrent updates to one hotel without losing any', async () => {
    const result = await h.simulator.chaos('concurrent_updates', {
      propertyCode: hotel.propertyCode,
      dateOffset: 100,
    });
    expect(result.statuses.every((status) => status === 'processed')).toBe(true);
    for (let i = 0; i < 20; i += 1) {
      expect(await availability(addDays(result.date, i))).toBe(i % 5);
    }
  });

  it('processes a burst of synthetic hotels loading at once', async () => {
    const result = await h.simulator.chaos('burst', { hotels: 5, days: 60 });
    expect(result.hotels).toHaveLength(5);
    expect(result.statuses.length).toBeGreaterThanOrEqual(5);
    expect(result.statuses.every((status) => status === 'processed')).toBe(true);
    const properties = await prisma.connection.count({
      where: { propertyCode: { in: result.hotels }, status: 'active' },
    });
    expect(properties).toBe(5);
  });

  it('loads every fixture hotel', async () => {
    const results = await h.simulator.syncAll(h.hotels.slice(1).map((x) => x.propertyCode));
    for (const result of results) {
      expect(result.ari.messages.every((m) => m.result.status === 'processed')).toBe(true);
    }
  });

  it('a partner sees the CM changes in search, read from our database', async () => {
    const { propertyId } = await ids();
    await catalog.setPropertyStatus(propertyId, 'active', { actor: 'test:e2e' });
    const partner = await createPartnerWithKey();
    const checkIn = addDays(today, 30);
    const searchOnce = async () => {
      const query = new URLSearchParams({
        propertyIds: propertyId,
        checkIn,
        checkOut: addDays(checkIn, 1),
        adults: '2',
      });
      const response = await fetch(`${h.baseUrl}/availability?${query}`, {
        headers: { Authorization: `Bearer ${partner.apiKey}` },
      });
      expect(response.status).toBe(200);
      const body = await response.json();
      return body.properties[0].offers.find(
        (o) => o.roomType.name === 'Standard Double' && o.ratePlan.mealPlan === 'BB',
      );
    };
    // C03 set this night to 333.00 for 2 adults.
    expect((await searchOnce()).total.amount).toBe('333.00');

    await h.simulator.update({
      propertyCode: hotel.propertyCode,
      roomTypeCode: ROOM,
      ratePlanCode: PLAN,
      dateFrom: checkIn,
      prices: [{ adults: 2, amount: '299.00' }],
    });
    expect((await searchOnce()).total.amount).toBe('299.00');

    await h.simulator.update({
      propertyCode: hotel.propertyCode,
      roomTypeCode: ROOM,
      dateFrom: checkIn,
      count: 0,
    });
    expect(await searchOnce()).toBe(undefined);
  });
});
