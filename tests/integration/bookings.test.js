import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../../src/app.js';
import { prisma } from '../../src/shared/db.js';
import { getQueue, QUEUE_NAMES } from '../../src/shared/queue.js';
import { addDays, todayIn } from '../../src/shared/dates.js';
import { freezeClock, resetClock } from '../../src/shared/clock.js';
import * as delivery from '../../src/modules/delivery/index.js';
import * as bookings from '../../src/modules/bookings/index.js';
import { verifySignature } from '../../tools/mock-cm/lib/signature.js';
import { resetDatabase } from './helpers.js';
import {
  createPartnerWithKey,
  createProviderWithKey,
  createSellableHotel,
  createStaff,
  pushAri,
} from './fixtures.js';
import { startWebhookReceiver } from './webhook-receiver.js';

const app = createApp();
const CODE = 'BOOK-A';
let receiver;
let cm;
let otherCm;
let partnerA;
let partnerB;
let staffAuth;
let hotel;
const today = todayIn('Asia/Tbilisi');
const day = (n) => addDays(today, n);
let keyCounter = 0;
const newKey = () => `key-${process.pid}-${++keyCounter}`;

const as = (party) => ({ Authorization: `Bearer ${party.apiKey}` });

async function searchOffer({
  checkIn,
  checkOut,
  adults = 2,
  rooms = 1,
  childAges,
  plan = 'BB-FLEX',
  room = 'STD-DBL',
  partner = partnerA,
}) {
  const query = new URLSearchParams({
    propertyIds: hotel.propertyId,
    checkIn,
    checkOut,
    adults: String(adults),
    rooms: String(rooms),
    ...(childAges ? { childAges } : {}),
  });
  const res = await request(app).get(`/v1/availability?${query}`).set(as(partner));
  expect(res.status).toBe(200);
  return res.body.properties[0].offers.find(
    (o) => o.ratePlan.id === hotel.ratePlans[plan] && o.roomType.id === hotel.roomTypes[room],
  );
}

function book(offer, { key = newKey(), partner = partnerA, rooms, ...overrides } = {}) {
  return request(app)
    .post('/v1/bookings')
    .set({ ...as(partner), 'Idempotency-Key': key })
    .send({
      offerId: offer.offerId,
      expectedTotal: offer.total,
      rooms:
        rooms ??
        Array.from({ length: offer.rooms }, (_, i) => ({ guestName: `Guest ${i + 1}`, adults: 2 })),
      partnerReference: 'PR-1',
      ...overrides,
    });
}

function ack(bookingId, body, party = cm) {
  return request(app).post(`/v1/provider/bookings/${bookingId}/ack`).set(as(party)).send(body);
}

async function availabilityOn(date, roomType = 'STD-DBL') {
  const [row] = await prisma.$queryRaw`
    SELECT count FROM availability WHERE room_type_id = ${hotel.roomTypes[roomType]} AND date = ${date}::date`;
  return row.count;
}

/** A confirmed booking, ready for cancellation tests. */
async function confirmedBooking(offerParams, plan = 'BB-FLEX') {
  const offer = await searchOffer({ ...offerParams, plan });
  const created = await book(offer);
  expect(created.status).toBe(201);
  await ack(created.body.id, {
    type: 'create',
    result: 'confirmed',
    reservationCode: `R-${created.body.id}`,
  }).expect(200);
  return created.body;
}

beforeAll(async () => {
  await resetDatabase();
  await getQueue(QUEUE_NAMES.delivery).obliterate({ force: true });
  receiver = await startWebhookReceiver();
  cm = await createProviderWithKey({ webhookUrl: receiver.url('/cm') });
  otherCm = await createProviderWithKey();
  partnerA = await createPartnerWithKey({ webhookUrl: receiver.url('/partner-a') });
  partnerB = await createPartnerWithKey({ webhookUrl: receiver.url('/partner-b') });
  const staff = await createStaff(app);
  staffAuth = { Authorization: `Bearer ${staff.token}` };
  hotel = await createSellableHotel(app, {
    apiKey: cm.apiKey,
    staffToken: staff.token,
    code: CODE,
    from: today,
    days: 90,
  });
});

afterEach(() => resetClock());

afterAll(async () => {
  await receiver?.close();
});

describe('POST /bookings', () => {
  it('creates a pending booking, holds the rooms and queues booking.created for the CM', async () => {
    const offer = await searchOffer({ checkIn: day(10), checkOut: day(12), rooms: 2 });
    const before = await availabilityOn(day(10));
    const res = await book(offer, {
      rooms: [
        { guestName: 'Nino Beridze', adults: 2 },
        { guestName: 'Giorgi Beridze', adults: 2 },
      ],
      specialRequests: 'Late arrival',
    });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      status: 'pending',
      property: { id: hotel.propertyId, name: 'Hotel A Tbilisi' },
      roomType: { id: hotel.roomTypes['STD-DBL'], name: 'Standard Double' },
      ratePlan: { id: hotel.ratePlans['BB-FLEX'], mealPlan: 'BB' },
      checkIn: day(10),
      checkOut: day(12),
      total: { amount: '320.00', currency: 'USD' },
      cancellationPolicy: { freeUntilDaysBefore: 3, penalty: { type: 'nights', value: 1 } },
      penalty: null,
      partnerReference: 'PR-1',
      hotelReservationCode: null,
      specialRequests: 'Late arrival',
      confirmedAt: null,
    });
    expect(res.body.rooms[1]).toEqual({
      guestName: 'Giorgi Beridze',
      adults: 2,
      childAges: [],
      nightlyPrices: [
        { date: day(10), amount: '80.00' },
        { date: day(11), amount: '80.00' },
      ],
    });
    expect(await availabilityOn(day(10))).toBe(before - 2);
    expect(await availabilityOn(day(12))).toBe(before);

    const deliveries = await delivery.listDeliveriesOfBooking(res.body.id);
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]).toMatchObject({
      targetType: 'provider',
      targetId: cm.provider.id,
      event: 'booking.created',
      status: 'pending',
    });
    expect(deliveries[0].payload).toMatchObject({
      event: 'booking.created',
      bookingId: res.body.id,
      propertyCode: CODE,
      total: { amount: '320.00', currency: 'USD' },
      payment: { type: 'invoice_partner' },
      partner: {
        legalName: 'Partner LLC',
        taxId: 'GE-123',
        billingEmail: 'billing@partner.example',
      },
      specialRequests: 'Late arrival',
    });
    expect(deliveries[0].payload.rooms[0]).toMatchObject({
      roomTypeCode: 'STD-DBL',
      ratePlanCode: 'BB-FLEX',
      guestName: 'Nino Beridze',
    });
  });

  it('replays a success for the same key and body, refuses the key with another body', async () => {
    const offer = await searchOffer({ checkIn: day(14), checkOut: day(15) });
    const key = newKey();
    const first = await book(offer, { key });
    const again = await book(offer, { key });
    expect(again.status).toBe(201);
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect(again.body).toEqual(first.body);
    const other = await book(offer, { key, partnerReference: 'PR-OTHER' });
    expect(other.status).toBe(422);
    expect(other.body.error.code).toBe('idempotency_mismatch');
    expect(
      await prisma.booking.count({
        where: { partnerReference: 'PR-1', checkIn: new Date(`${day(14)}T00:00:00Z`) },
      }),
    ).toBe(1);
    // Keys are per partner.
    const otherPartner = await book(
      await searchOffer({ checkIn: day(14), checkOut: day(15), partner: partnerB }),
      { key, partner: partnerB },
    );
    expect(otherPartner.status).toBe(201);
  });

  it('does not store errors: the same key works once the request is corrected', async () => {
    const offer = await searchOffer({ checkIn: day(16), checkOut: day(17) });
    const key = newKey();
    const wrong = await book(offer, { key, expectedTotal: { amount: '1.00', currency: 'USD' } });
    expect(wrong.status).toBe(409);
    expect(wrong.body.error).toMatchObject({
      code: 'price_changed',
      details: {
        expectedTotal: { amount: '1.00', currency: 'USD' },
        currentTotal: { amount: '80.00', currency: 'USD' },
      },
    });
    const right = await book(offer, { key });
    expect(right.status).toBe(201);
  });

  it('answers price_changed when the CM changed the price after the search', async () => {
    const offer = await searchOffer({ checkIn: day(20), checkOut: day(21) });
    await pushAri(app, cm.apiKey, CODE, {
      rates: [
        {
          roomTypeCode: 'STD-DBL',
          ratePlanCode: 'BB-FLEX',
          dateFrom: day(20),
          dateTo: day(20),
          prices: [{ adults: 2, amount: '95.00' }],
        },
      ],
    });
    const res = await book(offer);
    expect(res.status).toBe(409);
    expect(res.body.error.details.currentTotal).toEqual({ amount: '95.00', currency: 'USD' });
  });

  it('answers not_available when the rooms are gone, and never oversells the last rooms', async () => {
    const offer = await searchOffer({ checkIn: day(22), checkOut: day(24) });
    await pushAri(app, cm.apiKey, CODE, {
      availability: [{ roomTypeCode: 'STD-DBL', dateFrom: day(23), dateTo: day(23), count: 0 }],
    });
    const gone = await book(offer);
    expect(gone.status).toBe(409);
    expect(gone.body.error).toMatchObject({
      code: 'not_available',
      details: { reason: 'no_availability', date: day(23) },
    });

    // FAM has 2 rooms: five concurrent bookings of one room each, exactly two succeed.
    const famOffer = await searchOffer({ checkIn: day(30), checkOut: day(32), room: 'FAM' });
    const results = await Promise.all(Array.from({ length: 5 }, () => book(famOffer)));
    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toEqual([201, 201, 409, 409, 409]);
    expect(await availabilityOn(day(30), 'FAM')).toBe(0);
  });

  it('checks the offer: tampered, expired and occupancy mismatches', async () => {
    const offer = await searchOffer({ checkIn: day(25), checkOut: day(26), childAges: '4' });
    const tampered = await book(
      { ...offer, offerId: `${offer.offerId.slice(0, -2)}xx` },
      { rooms: [{ guestName: 'A', adults: 2, childAges: [4] }] },
    );
    expect(tampered.status).toBe(400);

    const wrongOccupancy = await book(offer, { rooms: [{ guestName: 'A', adults: 2 }] });
    expect(wrongOccupancy.status).toBe(400);
    expect(wrongOccupancy.body.error.details.fields[0].path).toBe('body.rooms.0.childAges');
    const tooManyRooms = await book(offer, {
      rooms: [
        { guestName: 'A', adults: 2, childAges: [4] },
        { guestName: 'B', adults: 2, childAges: [4] },
      ],
    });
    expect(tooManyRooms.status).toBe(400);

    freezeClock(new Date(Date.now() + 31 * 60_000));
    const expired = await book(offer, { rooms: [{ guestName: 'A', adults: 2, childAges: [4] }] });
    expect(expired.status).toBe(422);
    expect(expired.body.error.code).toBe('offer_expired');
  });

  it('needs an Idempotency-Key and the partner:book scope', async () => {
    const offer = await searchOffer({ checkIn: day(27), checkOut: day(28) });
    const noKey = await request(app)
      .post('/v1/bookings')
      .set(as(partnerA))
      .send({
        offerId: offer.offerId,
        expectedTotal: offer.total,
        rooms: [{ guestName: 'A', adults: 2 }],
      });
    expect(noKey.status).toBe(400);
    const asProvider = await book(offer, { partner: cm });
    expect(asProvider.status).toBe(403);
  });
});

describe('webhook delivery', () => {
  it('signs and delivers booking.created to the CM', async () => {
    receiver.clear();
    const created = await book(await searchOffer({ checkIn: day(35), checkOut: day(36) }));
    const [pending] = await delivery.listDeliveriesOfBooking(created.body.id);
    expect(await delivery.attemptDelivery(pending.id)).toBe('delivered');
    expect(await delivery.attemptDelivery(pending.id)).toBe('skipped');

    const [hit] = receiver.on('/cm');
    expect(hit.headers['x-ua-event']).toBe('booking.created');
    expect(hit.headers['x-ua-delivery-id']).toBe(pending.id);
    expect(hit.headers['content-type']).toBe('application/json');
    expect(verifySignature(cm.webhookSecret, hit.headers['x-ua-signature'], hit.raw)).toEqual({
      ok: true,
    });
    expect(verifySignature('whsec_wrong', hit.headers['x-ua-signature'], hit.raw).ok).toBe(false);
    expect(hit.body.bookingId).toBe(created.body.id);

    const [done] = await delivery.listDeliveriesOfBooking(created.body.id);
    expect(done).toMatchObject({ status: 'delivered', attempts: 1, lastError: null });
  });

  it('retries on the 10s, 30s, 2m, 10m, 30m, 1h, 3h, 6h schedule, then fails with an alert', async () => {
    receiver.respond('/cm', 503);
    const created = await book(await searchOffer({ checkIn: day(37), checkOut: day(38) }));
    const [pending] = await delivery.listDeliveriesOfBooking(created.body.id);
    const delays = [];
    for (let attempt = 1; attempt <= 9; attempt += 1) {
      const before = Date.now();
      const outcome = await delivery.attemptDelivery(pending.id);
      const row = await prisma.webhookDelivery.findUnique({ where: { id: pending.id } });
      if (attempt < 9) {
        expect(outcome).toBe('retry');
        expect(row.lastError).toBe('HTTP 503');
        delays.push(Math.round((row.nextAttemptAt.getTime() - before) / 1000));
        await prisma.webhookDelivery.update({
          where: { id: pending.id },
          data: { nextAttemptAt: new Date() },
        });
      } else {
        expect(outcome).toBe('failed');
        expect(row).toMatchObject({ status: 'failed', attempts: 9 });
      }
    }
    expect(delays).toEqual([10, 30, 120, 600, 1800, 3600, 10800, 21600]);

    const alerts = await request(app).get('/v1/admin/alerts').set(staffAuth);
    expect(
      alerts.body.data.some((a) => a.type === 'delivery_failed' && a.entityId === pending.id),
    ).toBe(true);

    receiver.respond('/cm', 200);
    const retried = await request(app)
      .post(`/v1/admin/webhook-deliveries/${pending.id}/retry`)
      .set(staffAuth);
    expect(retried.status).toBe(202);
    expect(retried.body).toMatchObject({ status: 'pending', attempts: 0 });
    expect(await delivery.attemptDelivery(pending.id)).toBe('delivered');
  });

  it('does not attempt a delivery before its time; the sweeper re-queues due ones', async () => {
    const created = await book(await searchOffer({ checkIn: day(39), checkOut: day(40) }));
    const [pending] = await delivery.listDeliveriesOfBooking(created.body.id);
    await prisma.webhookDelivery.update({
      where: { id: pending.id },
      data: { nextAttemptAt: new Date(Date.now() + 60_000) },
    });
    expect(await delivery.attemptDelivery(pending.id)).toBe('skipped');

    await getQueue(QUEUE_NAMES.delivery).obliterate({ force: true });
    await prisma.webhookDelivery.update({
      where: { id: pending.id },
      data: { nextAttemptAt: new Date(Date.now() - 120_000) },
    });
    expect(await delivery.sweepDueDeliveries()).toBeGreaterThanOrEqual(1);
    expect(await getQueue(QUEUE_NAMES.delivery).getJob(`${pending.id}-0`)).toBeTruthy();
  });
});

describe('acks', () => {
  it('confirms a booking, notifies the partner, and treats a repeat as a no-op', async () => {
    receiver.clear();
    const created = await book(await searchOffer({ checkIn: day(41), checkOut: day(43) }));
    const confirmed = await ack(created.body.id, {
      type: 'create',
      result: 'confirmed',
      reservationCode: 'HTL-1001',
    });
    expect(confirmed.status).toBe(200);
    expect(confirmed.body).toEqual({
      bookingId: created.body.id,
      status: 'confirmed',
      hotelReservationCode: 'HTL-1001',
    });

    const view = await request(app).get(`/v1/bookings/${created.body.id}`).set(as(partnerA));
    expect(view.body).toMatchObject({ status: 'confirmed', hotelReservationCode: 'HTL-1001' });
    expect(view.body.confirmedAt).not.toBe(null);

    const partnerDeliveries = (await delivery.listDeliveriesOfBooking(created.body.id)).filter(
      (d) => d.targetType === 'partner',
    );
    expect(partnerDeliveries).toHaveLength(1);
    expect(partnerDeliveries[0].payload).toMatchObject({
      event: 'booking.confirmed',
      bookingId: created.body.id,
      status: 'confirmed',
      hotelReservationCode: 'HTL-1001',
      partnerReference: 'PR-1',
      penalty: null,
    });
    expect(await delivery.attemptDelivery(partnerDeliveries[0].id)).toBe('delivered');
    const [hit] = receiver.on('/partner-a');
    expect(verifySignature(partnerA.webhookSecret, hit.headers['x-ua-signature'], hit.raw)).toEqual(
      { ok: true },
    );

    const repeat = await ack(created.body.id, {
      type: 'create',
      result: 'confirmed',
      reservationCode: 'HTL-1001',
    });
    expect(repeat.status).toBe(200);
    expect(
      (await delivery.listDeliveriesOfBooking(created.body.id)).filter(
        (d) => d.targetType === 'partner',
      ),
    ).toHaveLength(1);

    expect(
      (
        await ack(created.body.id, {
          type: 'create',
          result: 'confirmed',
          reservationCode: 'OTHER',
        })
      ).status,
    ).toBe(409);
    expect(
      (await ack(created.body.id, { type: 'create', result: 'rejected', reason: 'x' })).status,
    ).toBe(409);
    expect((await ack(created.body.id, { type: 'cancel', result: 'confirmed' })).status).toBe(409);
  });

  it('needs a reservation code to confirm and hides other CMs bookings', async () => {
    const created = await book(await searchOffer({ checkIn: day(44), checkOut: day(45) }));
    expect((await ack(created.body.id, { type: 'create', result: 'confirmed' })).status).toBe(400);
    expect(
      (
        await ack(
          created.body.id,
          { type: 'create', result: 'confirmed', reservationCode: 'X' },
          otherCm,
        )
      ).status,
    ).toBe(404);
  });

  it('rejects a booking, releases the hold and tells the partner why', async () => {
    const offer = await searchOffer({ checkIn: day(46), checkOut: day(48), rooms: 2 });
    const before = await availabilityOn(day(46));
    const created = await book(offer);
    expect(await availabilityOn(day(46))).toBe(before - 2);
    const rejected = await ack(created.body.id, {
      type: 'create',
      result: 'rejected',
      reason: 'Overbooked',
    });
    expect(rejected.body.status).toBe('rejected');
    expect(await availabilityOn(day(46))).toBe(before);
    const view = await request(app).get(`/v1/bookings/${created.body.id}`).set(as(partnerA));
    expect(view.body).toMatchObject({ status: 'rejected', rejectionReason: 'Overbooked' });
    const [notice] = (await delivery.listDeliveriesOfBooking(created.body.id)).filter(
      (d) => d.targetType === 'partner',
    );
    expect(notice.payload).toMatchObject({
      event: 'booking.rejected',
      status: 'rejected',
      reason: 'Overbooked',
    });
    expect((await ack(created.body.id, { type: 'create', result: 'rejected' })).status).toBe(200);
  });
});

describe('cancellation', () => {
  it('is refused for pending bookings', async () => {
    const created = await book(await searchOffer({ checkIn: day(50), checkOut: day(51) }));
    const res = await request(app)
      .post(`/v1/bookings/${created.body.id}/cancel`)
      .set({ ...as(partnerA), 'Idempotency-Key': newKey() })
      .send({});
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('invalid_state');
  });

  it('is free before the free-until date and goes through cancel_pending to cancelled', async () => {
    receiver.clear();
    const booking = await confirmedBooking({ checkIn: day(52), checkOut: day(54) });
    const res = await request(app)
      .post(`/v1/bookings/${booking.id}/cancel`)
      .set({ ...as(partnerA), 'Idempotency-Key': newKey() })
      .send({ reason: 'Trip cancelled' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      status: 'cancel_pending',
      penalty: { amount: '0.00', currency: 'USD' },
    });

    const toCm = (await delivery.listDeliveriesOfBooking(booking.id)).find(
      (d) => d.event === 'booking.cancelled',
    );
    expect(toCm.payload).toMatchObject({
      event: 'booking.cancelled',
      bookingId: booking.id,
      propertyCode: CODE,
      hotelReservationCode: `R-${booking.id}`,
      penalty: { amount: '0.00', currency: 'USD' },
    });
    const again = await request(app)
      .post(`/v1/bookings/${booking.id}/cancel`)
      .set({ ...as(partnerA), 'Idempotency-Key': newKey() })
      .send({});
    expect(again.status).toBe(200);
    expect(again.body.status).toBe('cancel_pending');

    const done = await ack(booking.id, { type: 'cancel', result: 'confirmed' });
    expect(done.body.status).toBe('cancelled');
    const view = await request(app).get(`/v1/bookings/${booking.id}`).set(as(partnerA));
    expect(view.body.cancelledAt).not.toBe(null);
    const notice = (await delivery.listDeliveriesOfBooking(booking.id)).find(
      (d) => d.payload.event === 'booking.cancelled' && d.targetType === 'partner',
    );
    expect(notice.payload).toMatchObject({
      status: 'cancelled',
      penalty: { amount: '0.00', currency: 'USD' },
    });
    expect((await ack(booking.id, { type: 'cancel', result: 'confirmed' })).status).toBe(200);
  });

  it('charges the policy penalty after the free-until date, and 100% for non-refundable', async () => {
    // BB-FLEX: free until 3 days before check-in, then one night (x rooms).
    const late = await confirmedBooking({ checkIn: day(2), checkOut: day(4), rooms: 2 });
    const lateRes = await request(app)
      .post(`/v1/bookings/${late.id}/cancel`)
      .set({ ...as(partnerA), 'Idempotency-Key': newKey() })
      .send({});
    expect(lateRes.body.penalty).toEqual({ amount: '160.00', currency: 'USD' });

    const nonRefundable = await confirmedBooking({ checkIn: day(60), checkOut: day(63) }, 'RO-NR');
    const nrRes = await request(app)
      .post(`/v1/bookings/${nonRefundable.id}/cancel`)
      .set({ ...as(partnerA), 'Idempotency-Key': newKey() })
      .send({});
    expect(nrRes.body.penalty).toEqual({ amount: '204.00', currency: 'USD' });
  });

  it('can be refused by the hotel: back to confirmed, penalty cleared', async () => {
    const booking = await confirmedBooking({ checkIn: day(55), checkOut: day(56) });
    await request(app)
      .post(`/v1/bookings/${booking.id}/cancel`)
      .set({ ...as(partnerA), 'Idempotency-Key': newKey() })
      .send({})
      .expect(200);
    const refused = await ack(booking.id, {
      type: 'cancel',
      result: 'rejected',
      reason: 'Guest already checked in',
    });
    expect(refused.body.status).toBe('confirmed');
    const view = await request(app).get(`/v1/bookings/${booking.id}`).set(as(partnerA));
    expect(view.body).toMatchObject({ status: 'confirmed', penalty: null });
    const notice = (await delivery.listDeliveriesOfBooking(booking.id)).find(
      (d) => d.event === 'booking.cancel_rejected',
    );
    expect(notice.payload).toMatchObject({
      status: 'confirmed',
      reason: 'Guest already checked in',
    });
    expect((await ack(booking.id, { type: 'cancel', result: 'rejected' })).status).toBe(200);
  });
});

describe('pull fallback and visibility', () => {
  it('lists what the CM still has to acknowledge, oldest first, with webhook bodies', async () => {
    const pending = await request(app)
      .get('/v1/provider/bookings?status=pending_ack&limit=2')
      .set(as(cm));
    expect(pending.status).toBe(200);
    expect(pending.body.data).toHaveLength(2);
    expect(pending.body.nextCursor).not.toBe(null);
    const all = [];
    let cursor = null;
    do {
      const page = await request(app)
        .get(`/v1/provider/bookings?status=pending_ack&limit=3${cursor ? `&cursor=${cursor}` : ''}`)
        .set(as(cm));
      all.push(...page.body.data);
      cursor = page.body.nextCursor;
    } while (cursor);
    const awaiting = await prisma.booking.count({
      where: { providerId: cm.provider.id, status: { in: ['pending', 'cancel_pending'] } },
    });
    expect(all).toHaveLength(awaiting);
    expect(new Set(all.map((e) => e.bookingId)).size).toBe(awaiting);
    expect(all.every((e) => e.event === 'booking.created' || e.event === 'booking.cancelled')).toBe(
      true,
    );

    const none = await request(app)
      .get('/v1/provider/bookings?status=pending_ack')
      .set(as(otherCm));
    expect(none.body.data).toEqual([]);
  });

  it('keeps partners apart', async () => {
    const mine = await request(app).get('/v1/bookings?limit=100').set(as(partnerA));
    const theirs = await request(app).get('/v1/bookings?limit=100').set(as(partnerB));
    const mineIds = new Set(mine.body.data.map((b) => b.id));
    expect(theirs.body.data.every((b) => !mineIds.has(b.id))).toBe(true);
    const peek = await request(app).get(`/v1/bookings/${mine.body.data[0].id}`).set(as(partnerB));
    expect(peek.status).toBe(404);
    const cancelOther = await request(app)
      .post(`/v1/bookings/${mine.body.data[0].id}/cancel`)
      .set({ ...as(partnerB), 'Idempotency-Key': newKey() })
      .send({});
    expect(cancelOther.status).toBe(404);
    const confirmedOnly = await request(app).get('/v1/bookings?status=confirmed').set(as(partnerA));
    expect(confirmedOnly.body.data.every((b) => b.status === 'confirmed')).toBe(true);
  });
});

describe('admin and scheduled checks', () => {
  it('lists bookings with ack due times and raises ack-timeout alerts', async () => {
    const created = await book(await searchOffer({ checkIn: day(65), checkOut: day(66) }));
    const list = await request(app).get('/v1/admin/bookings?status=pending').set(staffAuth);
    const row = list.body.data.find((b) => b.booking.id === created.body.id);
    expect(row).toMatchObject({ partnerId: partnerA.partner.id, providerId: cm.provider.id });
    expect(Date.parse(row.ackDueAt) - Date.parse(created.body.createdAt)).toBe(15 * 60_000);

    await prisma.booking.update({
      where: { id: created.body.id },
      data: { statusChangedAt: new Date(Date.now() - 16 * 60_000) },
    });
    expect(await bookings.checkAckTimeouts()).toBeGreaterThanOrEqual(1);
    const alerts = await request(app).get('/v1/admin/alerts').set(staffAuth);
    const alert = alerts.body.data.find(
      (a) => a.type === 'booking_ack_timeout' && a.entityId === created.body.id,
    );
    expect(alert).toMatchObject({ severity: 'critical', entity: 'booking' });
  });

  it('lists deliveries and queues a resync request', async () => {
    const failed = await request(app)
      .get('/v1/admin/webhook-deliveries?status=delivered')
      .set(staffAuth);
    expect(failed.status).toBe(200);
    expect(failed.body.data.every((d) => d.status === 'delivered')).toBe(true);

    const connection = await prisma.connection.findFirst({ where: { propertyCode: CODE } });
    const resync = await request(app)
      .post(`/v1/admin/connections/${connection.id}/resync`)
      .set(staffAuth);
    expect(resync.status).toBe(202);
    const row = await prisma.webhookDelivery.findUnique({ where: { id: resync.body.deliveryId } });
    expect(row).toMatchObject({ event: 'resync.requested', targetId: cm.provider.id });
    expect(row.payload).toMatchObject({ event: 'resync.requested', propertyCode: CODE });
  });

  it('purges idempotency keys after 24 hours', async () => {
    await prisma.idempotencyKey.updateMany({
      data: { createdAt: new Date(Date.now() - 25 * 3600_000) },
    });
    expect(await bookings.purgeIdempotencyKeys()).toBeGreaterThan(0);
    expect(await prisma.idempotencyKey.count()).toBe(0);
  });
});
