/**
 * Certification cases C10-C14 and the partner scenarios, end to end: mock-partner books over
 * the Partner API, the API delivers signed webhooks to mock-cm over HTTP, mock-cm acks over
 * the Provider API and pushes its new availability, partners get their webhooks.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { prisma } from '../../src/shared/db.js';
import * as catalog from '../../src/modules/catalog/index.js';
import { signatureHeader } from '../../src/modules/delivery/index.js';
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

async function bookOnce(partner = h.partnerSim.clients.a) {
  const list = await partner.listProperties();
  const checkIn = new Date(Date.now() + 40 * 86_400_000).toISOString().slice(0, 10);
  const checkOut = new Date(Date.now() + 42 * 86_400_000).toISOString().slice(0, 10);
  const search = await partner.search({
    propertyIds: list.body.data.map((p) => p.id).join(','),
    checkIn,
    checkOut,
    adults: '2',
  });
  const offer = search.body.properties.find((p) => p.offers.length > 0).offers[0];
  const res = await partner.book(`e2e-${Math.random()}`, {
    offerId: offer.offerId,
    expectedTotal: offer.total,
    rooms: [{ guestName: 'E2E Guest', adults: 2 }],
  });
  expect(res.status).toBe(201);
  return res.body;
}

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
  it('C10 the CM receives a signed booking.created and confirms it with its reservation code', async () => {
    const booking = await bookOnce();
    await waitUntil(async () => (await bookingStatus(booking.id)) === 'confirmed', 'confirmation');
    const desk = h.desk.booking(booking.id);
    expect(desk.created.bookingId).toBe(booking.id);
    expect(desk.acks).toEqual([
      expect.objectContaining({ type: 'create', result: 'confirmed', status: 200 }),
    ]);
    const row = await prisma.booking.findUnique({ where: { id: booking.id } });
    expect(row.hotelReservationCode).toBe(desk.reservationCode);
    // The partner hears about it.
    await waitUntil(
      () =>
        h.partnerSim.received.a.find(
          (e) => e.body.bookingId === booking.id && e.body.event === 'booking.confirmed',
        ),
      'booking.confirmed webhook',
    );
  });

  it('C11 the CM rejects a booking it cannot honour, with a reason', async () => {
    h.desk.setMode('reject');
    try {
      const booking = await bookOnce();
      await waitUntil(async () => (await bookingStatus(booking.id)) === 'rejected', 'rejection');
      const row = await prisma.booking.findUnique({ where: { id: booking.id } });
      expect(row.rejectionReason).toMatch(/reject mode/);
    } finally {
      h.desk.setMode('auto');
    }
  });

  it('C12 the CM confirms a cancellation and releases the rooms', async () => {
    const booking = await bookOnce();
    await waitUntil(async () => (await bookingStatus(booking.id)) === 'confirmed', 'confirmation');
    const res = await h.partnerSim.clients.a.cancel(`e2e-cancel-${booking.id}`, booking.id, {});
    expect(res.body.status).toBe('cancel_pending');
    await waitUntil(async () => (await bookingStatus(booking.id)) === 'cancelled', 'cancellation');
    expect(h.desk.booking(booking.id).acks.map((a) => `${a.type}:${a.result}`)).toEqual([
      'create:confirmed',
      'cancel:confirmed',
    ]);
  });

  it('C13 webhooks: bad signatures refused, duplicates ignored, delivery recovers after CM downtime', async () => {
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
    const first = await post(signatureHeader(h.cm.webhookSecret, body, t), 'dlv_test2');
    expect(await first.json()).toEqual({ received: true });
    const again = await post(signatureHeader(h.cm.webhookSecret, body, t), 'dlv_test2');
    expect(await again.json()).toEqual({ duplicate: true });
    await h.desk.idle();

    h.desk.setMode('down');
    const booking = await bookOnce();
    const failedAttempt = await waitUntil(async () => {
      const row = await prisma.webhookDelivery.findFirst({
        where: { bookingId: booking.id, event: 'booking.created' },
      });
      return row?.attempts >= 1 && row.lastError ? row : null;
    }, 'a failed attempt');
    expect(failedAttempt.lastError).toBe('HTTP 503');
    h.desk.setMode('auto');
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

  it('C14 pull fallback: the CM lists pending acks and acknowledges them', async () => {
    h.desk.setMode('silent');
    try {
      const booking = await bookOnce();
      await waitUntil(async () => {
        const row = await prisma.webhookDelivery.findFirst({
          where: { bookingId: booking.id, event: 'booking.created' },
        });
        return row?.status === 'delivered';
      }, 'webhook delivered');
      expect(await bookingStatus(booking.id)).toBe('pending');
      const handled = await h.desk.pullOnce();
      expect(handled).toBeGreaterThanOrEqual(1);
      expect(await bookingStatus(booking.id)).toBe('confirmed');
    } finally {
      h.desk.setMode('auto');
    }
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
