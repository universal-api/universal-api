/**
 * Certification cases C10-C14 and the partner scenarios, end to end: mock-partner books over
 * the Partner API, the API delivers signed webhooks to mock-cm over HTTP, mock-cm acks over
 * the Provider API and pushes its new availability, partners get their webhooks.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { prisma } from '../../src/shared/db.js';
import * as catalog from '../../src/modules/catalog/index.js';
import { signatureHeader } from '../../src/modules/delivery/index.js';
import { publicProduct } from '../../tools/mock-cm/lib/data.js';
import { startHarness } from './harness.js';

let h;

async function waitUntil(check, label, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

const bookingStatus = async (id) => (await prisma.booking.findUnique({ where: { id } })).status;

const isoDay = (n) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

/** Search the fixture hotels for a stay and return the first hotel with offers. */
async function searchStay(partner, checkIn, checkOut) {
  const list = await partner.listProperties();
  const search = await partner.search({
    propertyIds: list.body.data.map((p) => p.id).join(','),
    checkIn,
    checkOut,
    adults: '2',
  });
  return search.body.properties.find((p) => p.offers.length > 0);
}

async function bookOnce({ partner = h.partnerSim.clients.a, specialRequests } = {}) {
  const hotel = await searchStay(partner, isoDay(40), isoDay(42));
  const offer = hotel.offers[0];
  const res = await partner.book(`e2e-${Math.random()}`, {
    offerId: offer.offerId,
    expectedTotal: offer.total,
    rooms: [{ guestName: 'E2E Guest', adults: 2 }],
    ...(specialRequests ? { specialRequests } : {}),
  });
  expect(res.status).toBe(201);
  return res.body;
}

const ourAvailability = async (booking) => {
  const rows = await prisma.availability.findMany({
    where: {
      roomTypeId: booking.roomType.id,
      date: {
        gte: new Date(`${booking.checkIn}T00:00:00Z`),
        lt: new Date(`${booking.checkOut}T00:00:00Z`),
      },
    },
    orderBy: { date: 'asc' },
  });
  return rows.map((r) => r.count);
};

const partnerGot = (bookingId, event) =>
  waitUntil(
    () =>
      h.partnerSim.received.a.find((e) => e.body.bookingId === bookingId && e.body.event === event),
    `${event} webhook to the partner`,
  );

function report(result) {
  return result.passed ? 'passed' : JSON.stringify(result.steps.filter((s) => !s.ok));
}

beforeAll(async () => {
  h = await startHarness({ bookings: true, days: 120 });
  for (const result of await h.simulator.syncAll()) {
    expect(result.ari.messages.every((m) => m.result.status === 'processed')).toBe(true);
    await catalog.setPropertyStatus(result.product.property.propertyId, 'active', {
      actor: 'test:e2e',
    });
  }
});

afterAll(async () => {
  await h?.stop();
});

describe('partner scenarios against mock-cm', () => {
  for (const name of ['happy', 'retry-same-key', 'price-changed', 'reject', 'race', 'isolation']) {
    it(name, async () => {
      const result = await h.partnerSim.run(name);
      expect(report(result)).toBe('passed');
    });
  }
});

describe('certification C10-C14', () => {
  it('C10 new booking webhook: the CM confirms with its reservation code; the partner gets booking.confirmed', async () => {
    const booking = await bookOnce();
    await waitUntil(async () => (await bookingStatus(booking.id)) === 'confirmed', 'confirmation');
    const desk = h.desk.booking(booking.id);
    expect(desk.created.bookingId).toBe(booking.id);
    expect(desk.acks).toEqual([
      expect.objectContaining({ type: 'create', result: 'confirmed', status: 200 }),
    ]);
    const row = await prisma.booking.findUnique({ where: { id: booking.id } });
    expect(row.hotelReservationCode).toBe(desk.reservationCode);
    const event = await partnerGot(booking.id, 'booking.confirmed');
    expect(event.body.hotelReservationCode).toBe(desk.reservationCode);
  });

  it('C11 CM cannot accept: rejected with a reason, hold released, partner gets booking.rejected', async () => {
    const hotel = await searchStay(h.partnerSim.clients.a, isoDay(40), isoDay(42));
    const probe = { roomType: hotel.offers[0].roomType, checkIn: isoDay(40), checkOut: isoDay(42) };
    const before = await ourAvailability(probe);
    const booking = await bookOnce({ specialRequests: 'Sea view [sim:reject]' });
    await waitUntil(async () => (await bookingStatus(booking.id)) === 'rejected', 'rejection');
    const row = await prisma.booking.findUnique({ where: { id: booking.id } });
    expect(row.rejectionReason).toBe('No rooms left (mock-cm)');
    expect(await ourAvailability(booking)).toEqual(before);
    const event = await partnerGot(booking.id, 'booking.rejected');
    expect(event.body.reason).toBe('No rooms left (mock-cm)');
  });

  it('C12 cancellation: the CM accepts, the booking is cancelled, the partner gets booking.cancelled', async () => {
    const booking = await bookOnce();
    await waitUntil(async () => (await bookingStatus(booking.id)) === 'confirmed', 'confirmation');
    const res = await h.partnerSim.clients.a.cancel(`e2e-cancel-${booking.id}`, booking.id, {});
    expect(res.body.status).toBe('cancel_pending');
    await waitUntil(async () => (await bookingStatus(booking.id)) === 'cancelled', 'cancellation');
    expect(h.desk.booking(booking.id).acks.map((a) => `${a.type}:${a.result}`)).toEqual([
      'create:confirmed',
      'cancel:confirmed',
    ]);
    const event = await partnerGot(booking.id, 'booking.cancelled');
    expect(event.body.penalty).toEqual(res.body.penalty);
  });

  it('C13 webhook endpoint down: the CM pulls pending bookings and acks them', async () => {
    h.desk.setWebhookDown(true);
    try {
      const booking = await bookOnce();
      const failed = await waitUntil(async () => {
        const row = await prisma.webhookDelivery.findFirst({
          where: { bookingId: booking.id, event: 'booking.created' },
        });
        return row?.attempts >= 1 && row.lastError ? row : null;
      }, 'a failed delivery attempt');
      expect(failed.lastError).toBe('HTTP 503');
      expect(await bookingStatus(booking.id)).toBe('pending');

      const pulled = await fetch(`${h.cmUrl}/control/chaos/pull`, { method: 'POST' });
      expect((await pulled.json()).handled).toBeGreaterThanOrEqual(1);
      expect(await bookingStatus(booking.id)).toBe('confirmed');
      await partnerGot(booking.id, 'booking.confirmed');
      const pending = await h.client.pendingBookings();
      expect(pending.body.data.find((e) => e.bookingId === booking.id)).toBeUndefined();
    } finally {
      h.desk.setWebhookDown(false);
    }
  });

  it('C14 hotel switched off, then on: not sellable after DELETE, sellable after the next property PUT', async () => {
    const fixture = h.hotels[2];
    const { checkIn, checkOut } = { checkIn: isoDay(50), checkOut: isoDay(52) };
    const ids = await h.partnerSim.clients.a.listProperties();
    const property = ids.body.data.find((p) => p.name === fixture.name);
    const search = () =>
      h.partnerSim.clients.a.search({ propertyIds: property.id, checkIn, checkOut, adults: '2' });
    expect((await search()).body.properties[0].offers.length).toBeGreaterThan(0);

    const off = await h.client.deleteProperty(fixture.propertyCode);
    expect(off.status).toBeLessThan(300);
    const hidden = await search();
    expect(hidden.body.properties.flatMap((p) => p.offers)).toEqual([]);

    const { propertyCode: _code, ...details } = publicProduct(fixture).property;
    const on = await h.client.putProperty(fixture.propertyCode, details);
    expect(on.status).toBe(200);
    const back = await search();
    expect(back.body.properties[0].offers.length).toBeGreaterThan(0);
  });

  it('webhook security: bad signatures refused, duplicate deliveries ignored, delivery recovers after downtime', async () => {
    const body = JSON.stringify({
      event: 'resync.requested',
      propertyCode: h.hotels[0].propertyCode,
      requestedAt: new Date().toISOString(),
    });
    const t = Math.floor(Date.now() / 1000);
    const post = (signature, deliveryId) =>
      fetch(`${h.cmUrl}/webhooks`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-UA-Event': 'resync.requested',
          'X-UA-Delivery-Id': deliveryId,
          'X-UA-Signature': signature,
        },
        body,
      });
    expect((await post(signatureHeader('whsec_wrong', body, t), 'dlv_test1')).status).toBe(401);
    expect(
      (await post(signatureHeader(h.cm.webhookSecret, body, t - 600), 'dlv_test0')).status,
    ).toBe(401);
    const first = await post(signatureHeader(h.cm.webhookSecret, body, t), 'dlv_test2');
    expect(await first.json()).toEqual({ received: true });
    const again = await post(signatureHeader(h.cm.webhookSecret, body, t), 'dlv_test2');
    expect(await again.json()).toEqual({ duplicate: true });
    await h.desk.idle();

    h.desk.setWebhookDown(true);
    const booking = await bookOnce();
    await waitUntil(async () => {
      const row = await prisma.webhookDelivery.findFirst({
        where: { bookingId: booking.id, event: 'booking.created' },
      });
      return row?.attempts >= 1 && row.lastError;
    }, 'a failed attempt');
    h.desk.setWebhookDown(false);
    await waitUntil(
      async () => (await bookingStatus(booking.id)) === 'confirmed',
      'confirmation after recovery',
    );
    const delivered = await prisma.webhookDelivery.findFirst({
      where: { bookingId: booking.id, event: 'booking.created' },
    });
    expect(delivered.status).toBe('delivered');
    expect(delivered.attempts).toBeGreaterThanOrEqual(2);
  });

  it('keeps inventory consistent: our availability matches the CM after every confirmation and cancellation', async () => {
    await h.desk.idle();
    await waitUntil(
      async () =>
        (await prisma.inboundMessage.count({
          where: { status: { in: ['received', 'processing'] } },
        })) === 0,
      'ARI messages processed',
    );
    expect(await prisma.inboundMessage.count({ where: { status: 'failed' } })).toBe(0);
    // Every stay night touched by a booking in this run: ours must equal the CM's inventory.
    const nights = await prisma.$queryRaw`
      SELECT DISTINCT c.property_code AS "propertyCode", x.code AS "roomTypeCode", a.date::text AS date, a.count
      FROM bookings b
      JOIN availability a ON a.room_type_id = b.room_type_id AND a.date >= b.check_in AND a.date < b.check_out
      JOIN connections c ON c.property_id = b.property_id AND c.status = 'active'
      JOIN external_refs x ON x.connection_id = c.id AND x.entity_type = 'room_type' AND x.internal_id = b.room_type_id`;
    expect(nights.length).toBeGreaterThan(0);
    const mismatches = nights.filter(
      (n) => n.count !== h.simulator.roomsLeft(n.propertyCode, n.roomTypeCode, n.date),
    );
    expect(mismatches).toEqual([]);
  });
});
