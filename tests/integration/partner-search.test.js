import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../../src/app.js';
import { addDays, todayIn } from '../../src/shared/dates.js';
import { verifyOffer } from '../../src/modules/ari/index.js';
import { resetDatabase } from './helpers.js';
import {
  createPartnerWithKey,
  createProviderWithKey,
  createSellableHotel,
  createStaff,
  pushAri,
  syncProduct,
} from './fixtures.js';

const app = createApp();
let cm;
let partner;
let staff;
let hotelA;
let hotelB;
let pending;
const today = todayIn('Asia/Tbilisi');
const day = (n) => addDays(today, n);

const asPartner = (path) =>
  request(app)
    .get(`/v1${path}`)
    .set({ Authorization: `Bearer ${partner.apiKey}` });

function search(params) {
  const query = new URLSearchParams({ adults: '2', ...params }).toString();
  return asPartner(`/availability?${query}`);
}

beforeAll(async () => {
  await resetDatabase();
  cm = await createProviderWithKey();
  partner = await createPartnerWithKey();
  staff = await createStaff(app);
  hotelA = await createSellableHotel(app, {
    apiKey: cm.apiKey,
    staffToken: staff.token,
    code: 'SEARCH-A',
    from: today,
  });
  hotelB = await createSellableHotel(app, {
    apiKey: cm.apiKey,
    staffToken: staff.token,
    code: 'SEARCH-B',
    from: today,
    hotel: { name: 'Batumi Hotel', city: 'Batumi', currency: 'GEL' },
  });
  const synced = await syncProduct(app, cm.apiKey, 'SEARCH-PENDING');
  pending = synced.property.body.propertyId;
});

describe('GET /properties', () => {
  it('lists only visible hotels, with filters and pagination', async () => {
    const all = await asPartner('/properties');
    expect(all.status).toBe(200);
    expect(all.body.data.map((p) => p.id).sort()).toEqual(
      [hotelA.propertyId, hotelB.propertyId].sort(),
    );

    const batumi = await asPartner('/properties?city=batumi');
    expect(batumi.body.data.map((p) => p.id)).toEqual([hotelB.propertyId]);
    expect((await asPartner('/properties?countryCode=AM')).body.data).toEqual([]);

    const first = await asPartner('/properties?limit=1');
    expect(first.body.data).toHaveLength(1);
    const second = await asPartner(`/properties?limit=1&cursor=${first.body.nextCursor}`);
    expect(second.body.data).toHaveLength(1);
    expect(second.body.nextCursor).toBe(null);
    expect(second.body.data[0].id).not.toBe(first.body.data[0].id);

    const future = await asPartner(
      `/properties?updatedSince=${encodeURIComponent(new Date(Date.now() + 60_000).toISOString())}`,
    );
    expect(future.body.data).toEqual([]);
  });

  it('rejects unknown query parameters', async () => {
    const res = await asPartner('/properties?status=pending');
    expect(res.status).toBe(400);
  });
});

describe('GET /properties/{id}', () => {
  it('returns details with active room types and rate plans', async () => {
    const res = await asPartner(`/properties/${hotelA.propertyId}`);
    expect(res.status).toBe(200);
    expect(res.body.roomTypes.map((r) => r.id).sort()).toEqual(
      Object.values(hotelA.roomTypes).sort(),
    );
    const nonRefundable = res.body.ratePlans.find((r) => r.id === hotelA.ratePlans['RO-NR']);
    expect(nonRefundable.roomTypeIds).toEqual([hotelA.roomTypes['STD-DBL']]);
  });

  it('hides pending and unknown hotels (404)', async () => {
    expect((await asPartner(`/properties/${pending}`)).status).toBe(404);
    expect((await asPartner('/properties/prop_doesnotexist')).status).toBe(404);
  });
});

describe('GET /properties/{id}/ari', () => {
  it('returns the raw calendar for up to 31 days', async () => {
    const res = await asPartner(`/properties/${hotelA.propertyId}/ari?from=${day(0)}&to=${day(2)}`);
    expect(res.status).toBe(200);
    const std = res.body.roomTypes.find((r) => r.roomTypeId === hotelA.roomTypes['STD-DBL']);
    expect(std.availability).toEqual([0, 1, 2].map((n) => ({ date: day(n), count: 5 })));
    const flex = std.ratePlans.find((r) => r.ratePlanId === hotelA.ratePlans['BB-FLEX']);
    expect(flex.currency).toBe('USD');
    expect(flex.rates).toHaveLength(6);
    expect(flex.rates[1]).toEqual({ date: day(0), adults: 2, amount: '80.00' });
  });

  it('rejects reversed or long ranges and hides invisible hotels', async () => {
    expect(
      (await asPartner(`/properties/${hotelA.propertyId}/ari?from=${day(5)}&to=${day(1)}`)).status,
    ).toBe(400);
    expect(
      (await asPartner(`/properties/${hotelA.propertyId}/ari?from=${day(0)}&to=${day(31)}`)).status,
    ).toBe(400);
    expect((await asPartner(`/properties/${pending}/ari?from=${day(0)}&to=${day(1)}`)).status).toBe(
      404,
    );
  });
});

describe('GET /availability', () => {
  it('returns offers per hotel, cheapest first, with prices, policy and a signed offer', async () => {
    const res = await search({
      propertyIds: `${hotelA.propertyId},${hotelB.propertyId}`,
      checkIn: day(10),
      checkOut: day(13),
    });
    expect(res.status).toBe(200);
    expect(res.body.properties.map((p) => p.propertyId)).toEqual([
      hotelA.propertyId,
      hotelB.propertyId,
    ]);
    const offers = res.body.properties[0].offers;
    expect(offers.map((o) => o.total.amount)).toEqual(['204.00', '240.00', '330.00']);

    const [nonRefundable, flex] = offers;
    expect(nonRefundable.ratePlan.id).toBe(hotelA.ratePlans['RO-NR']);
    expect(nonRefundable.cancellationPolicy).toEqual({
      freeUntil: null,
      penalty: { type: 'percent', value: 100, amount: '204.00' },
    });
    expect(flex).toMatchObject({
      roomType: { id: hotelA.roomTypes['STD-DBL'], name: 'Standard Double' },
      ratePlan: { mealPlan: 'BB' },
      available: 5,
      rooms: 1,
      total: { amount: '240.00', currency: 'USD' },
      cancellationPolicy: {
        freeUntil: day(7),
        penalty: { type: 'nights', value: 1, amount: '80.00' },
      },
    });
    expect(flex.nightlyPrices).toEqual(
      [10, 11, 12].map((n) => ({ date: day(n), amount: '80.00' })),
    );
    expect(Date.parse(flex.expiresAt) - Date.now()).toBeGreaterThan(29 * 60_000);

    const token = verifyOffer(flex.offerId);
    expect(token).toMatchObject({
      propertyId: hotelA.propertyId,
      roomTypeId: hotelA.roomTypes['STD-DBL'],
      ratePlanId: hotelA.ratePlans['BB-FLEX'],
      checkIn: day(10),
      checkOut: day(13),
      adults: 2,
      childAges: [],
      rooms: 1,
      totalCents: 24000,
      currency: 'USD',
    });
  });

  it('prices by adults per room and multiplies by rooms', async () => {
    const res = await search({
      propertyIds: hotelA.propertyId,
      checkIn: day(10),
      checkOut: day(12),
      adults: '3',
    });
    const offers = res.body.properties[0].offers;
    expect(offers).toHaveLength(1);
    expect(offers[0].roomType.id).toBe(hotelA.roomTypes.FAM);
    expect(offers[0].total.amount).toBe('240.00');

    const twoRooms = await search({
      propertyIds: hotelA.propertyId,
      checkIn: day(10),
      checkOut: day(12),
      adults: '1',
      rooms: '2',
    });
    expect(twoRooms.body.properties[0].offers.map((o) => o.total.amount)).toEqual([
      '238.00',
      '280.00',
      '400.00',
    ]);
    const threeRooms = await search({
      propertyIds: hotelA.propertyId,
      checkIn: day(10),
      checkOut: day(12),
      rooms: '3',
    });
    // FAM has only 2 rooms.
    expect(
      threeRooms.body.properties[0].offers.every((o) => o.roomType.id !== hotelA.roomTypes.FAM),
    ).toBe(true);
  });

  it('counts children against capacity without changing the price', async () => {
    const res = await search({
      propertyIds: hotelA.propertyId,
      checkIn: day(10),
      checkOut: day(11),
      childAges: '5',
    });
    expect(res.body.childAges).toEqual([5]);
    expect(res.body.properties[0].offers.map((o) => o.total.amount)).toEqual([
      '68.00',
      '80.00',
      '110.00',
    ]);
    const tooMany = await search({
      propertyIds: hotelA.propertyId,
      checkIn: day(10),
      checkOut: day(11),
      childAges: '5,7',
    });
    // STD-DBL allows 1 child; FAM allows 2 with 2 adults (occupancy 4).
    expect(tooMany.body.properties[0].offers.map((o) => o.roomType.id)).toEqual([
      hotelA.roomTypes.FAM,
    ]);
  });

  it('applies restrictions and availability from the stored ARI', async () => {
    await pushAri(app, cm.apiKey, 'SEARCH-A', {
      availability: [{ roomTypeCode: 'FAM', dateFrom: day(21), dateTo: day(21), count: 0 }],
      restrictions: [
        {
          roomTypeCode: 'STD-DBL',
          ratePlanCode: 'BB-FLEX',
          dateFrom: day(20),
          dateTo: day(20),
          minStay: 3,
        },
        {
          roomTypeCode: 'STD-DBL',
          ratePlanCode: 'RO-NR',
          dateFrom: day(22),
          dateTo: day(22),
          closedToDeparture: true,
        },
      ],
    });
    const res = await search({
      propertyIds: hotelA.propertyId,
      checkIn: day(20),
      checkOut: day(22),
    });
    // BB-FLEX: minStay 3 on arrival; RO-NR: closed to departure; FAM: sold out on day 21.
    expect(res.body.properties[0].offers).toEqual([]);

    const longer = await search({
      propertyIds: hotelA.propertyId,
      checkIn: day(20),
      checkOut: day(23),
    });
    expect(longer.body.properties[0].offers.map((o) => o.ratePlan.id)).toEqual([
      hotelA.ratePlans['RO-NR'],
      hotelA.ratePlans['BB-FLEX'],
    ]);
  });

  it('gives no offers beyond the loaded ARI or for a past check-in', async () => {
    const beyond = await search({
      propertyIds: hotelA.propertyId,
      checkIn: day(58),
      checkOut: day(61),
    });
    expect(beyond.body.properties[0].offers).toEqual([]);
    const past = await search({
      propertyIds: hotelA.propertyId,
      checkIn: day(-1),
      checkOut: day(1),
    });
    expect(past.body.properties).toEqual([
      { propertyId: hotelA.propertyId, currency: 'USD', offers: [] },
    ]);
  });

  it('leaves out unknown and hidden hotels', async () => {
    const res = await search({
      propertyIds: `prop_unknown,${pending},${hotelB.propertyId}`,
      checkIn: day(10),
      checkOut: day(11),
    });
    expect(res.body.properties.map((p) => p.propertyId)).toEqual([hotelB.propertyId]);
    expect(res.body.properties[0].currency).toBe('GEL');
  });

  it('validates the stay and the parameters', async () => {
    const base = { propertyIds: hotelA.propertyId };
    expect((await search({ ...base, checkIn: day(10), checkOut: day(10) })).status).toBe(400);
    expect((await search({ ...base, checkIn: day(1), checkOut: day(32) })).status).toBe(400);
    expect((await search({ ...base, checkIn: day(1), checkOut: day(31) })).status).toBe(200);
    expect((await search({ ...base, checkIn: day(1), checkOut: day(2), rooms: '6' })).status).toBe(
      400,
    );
    expect(
      (await search({ ...base, checkIn: day(1), checkOut: day(2), childAges: '18' })).status,
    ).toBe(400);
    const tooManyIds = Array.from({ length: 51 }, (_, i) => `prop_${i}`).join(',');
    expect(
      (await search({ propertyIds: tooManyIds, checkIn: day(1), checkOut: day(2) })).status,
    ).toBe(400);
    expect(
      (await asPartner(`/availability?checkIn=${day(1)}&checkOut=${day(2)}&adults=2`)).status,
    ).toBe(400);
  });

  it('refuses a provider key on partner routes', async () => {
    const res = await request(app)
      .get(`/v1/properties`)
      .set({ Authorization: `Bearer ${cm.apiKey}` });
    expect(res.status).toBe(403);
  });
});
