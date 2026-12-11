/**
 * Partner scenarios against the Universal API. Each returns a report with every step, so a
 * run doubles as a readable trace: { name, passed, steps: [{ step, ok, detail }] }.
 *
 *   happy           search, book, confirmed by the hotel, cancel, cancelled
 *   retry-same-key  the same Idempotency-Key returns the same booking; another body is refused
 *   price-changed   expected total + 0.01 gets 409 price_changed; booking at the current price works
 *   reject          [sim:reject] in specialRequests: booking.rejected arrives, availability restored
 *   race            available + 1 concurrent bookings (A and B): exactly `available` succeed,
 *                   the rest get 409 not_available
 *   isolation       partner B cannot see or cancel partner A's booking
 */
import { randomUUID } from 'node:crypto';

export const SCENARIOS = [
  'happy',
  'retry-same-key',
  'price-changed',
  'reject',
  'race',
  'isolation',
];

class StepFailed extends Error {}

function addDays(date, days) {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

/**
 * @param {{ partners: Record<'a' | 'b', ReturnType<typeof import('./client.js').createPartnerClient>>,
 *   events: (partner: string) => any[], log?: Function, waitTimeoutMs?: number }} context
 */
export function createScenarioRunner({ partners, events, log = () => {}, waitTimeoutMs = 60_000 }) {
  let stayOffset = 20;
  const key = () => `mp-${randomUUID()}`;

  /** Find a hotel with an offer, using a fresh stay window per call. */
  async function findOffer(partner = partners.a, { rooms = 1 } = {}) {
    const list = await partner.listProperties('?limit=100');
    if (list.status !== 200 || list.body.data.length === 0)
      throw new StepFailed('no visible hotels');
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const checkIn = addDays(new Date().toISOString().slice(0, 10), stayOffset);
      stayOffset = stayOffset >= 300 ? 20 : stayOffset + 3;
      const res = await partner.search({
        propertyIds: list.body.data
          .slice(0, 50)
          .map((p) => p.id)
          .join(','),
        checkIn,
        checkOut: addDays(checkIn, 2),
        adults: '2',
        rooms: String(rooms),
      });
      const hotel = res.body?.properties?.find((p) => p.offers.length > 0);
      if (hotel) {
        const offer =
          hotel.offers.find((o) => o.cancellationPolicy.freeUntil !== null) ?? hotel.offers[0];
        return { propertyId: hotel.propertyId, checkIn, checkOut: addDays(checkIn, 2), offer };
      }
    }
    throw new StepFailed('no offers found in the next 300 days');
  }

  const bookingBody = (offer, extra = {}) => ({
    offerId: offer.offerId,
    expectedTotal: offer.total,
    rooms: Array.from({ length: offer.rooms }, (_, i) => ({
      guestName: `Mock Guest ${i + 1}`,
      adults: 2,
    })),
    partnerReference: `MP-${randomUUID().slice(0, 8)}`,
    ...extra,
  });

  /** Wait for a webhook event about a booking, falling back to polling its status. */
  async function waitFor(partnerName, bookingId, event, status) {
    const deadline = Date.now() + waitTimeoutMs;
    while (Date.now() < deadline) {
      const hit = events(partnerName).find(
        (e) => e.body?.bookingId === bookingId && e.body?.event === event,
      );
      if (hit) return { via: 'webhook', body: hit.body };
      const polled = await partners[partnerName].getBooking(bookingId);
      if (
        polled.status === 200 &&
        polled.body.status === status &&
        Date.now() > deadline - waitTimeoutMs / 2
      ) {
        return { via: 'poll', body: polled.body };
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new StepFailed(`no ${event} for ${bookingId} within ${waitTimeoutMs} ms`);
  }

  /** The offer for the same room type and rate plan in a fresh search, or null. */
  async function sameOffer(partner, { propertyId, checkIn, checkOut, offer }) {
    const res = await partner.search({ propertyIds: propertyId, checkIn, checkOut, adults: '2' });
    return (
      res.body.properties?.[0]?.offers.find(
        (o) => o.roomType.id === offer.roomType.id && o.ratePlan.id === offer.ratePlan.id,
      ) ?? null
    );
  }

  /** Cancel a booking once confirmed, so scenarios leave inventory as they found it. */
  async function cleanup(partnerName, bookingId) {
    await waitFor(partnerName, bookingId, 'booking.confirmed', 'confirmed');
    const res = await partners[partnerName].cancel(key(), bookingId, {
      reason: 'scenario cleanup',
    });
    if (res.status === 200) await waitFor(partnerName, bookingId, 'booking.cancelled', 'cancelled');
  }

  const scenarios = {
    async happy(step) {
      const { offer } = await step('search', () => findOffer());
      const booked = await step('book', async () => {
        const res = await partners.a.book(key(), bookingBody(offer));
        if (res.status !== 201 || res.body.status !== 'pending')
          throw new StepFailed(`HTTP ${res.status} ${JSON.stringify(res.body)}`);
        return res.body;
      });
      const confirmed = await step('booking.confirmed', () =>
        waitFor('a', booked.id, 'booking.confirmed', 'confirmed'),
      );
      await step('confirmed booking has a hotel reservation code', async () => {
        const res = await partners.a.getBooking(booked.id);
        if (res.body.status !== 'confirmed' || !res.body.hotelReservationCode)
          throw new StepFailed(JSON.stringify(res.body));
        return { hotelReservationCode: res.body.hotelReservationCode, via: confirmed.via };
      });
      await step('cancel', async () => {
        const res = await partners.a.cancel(key(), booked.id, { reason: 'Plans changed' });
        if (res.status !== 200 || res.body.status !== 'cancel_pending')
          throw new StepFailed(`HTTP ${res.status} ${JSON.stringify(res.body)}`);
        return { penalty: res.body.penalty };
      });
      await step('booking.cancelled', () =>
        waitFor('a', booked.id, 'booking.cancelled', 'cancelled'),
      );
    },

    async 'retry-same-key'(step) {
      const { offer } = await step('search', () => findOffer());
      const idempotencyKey = key();
      const body = bookingBody(offer);
      const first = await step('book', async () => {
        const res = await partners.a.book(idempotencyKey, body);
        if (res.status !== 201) throw new StepFailed(`HTTP ${res.status}`);
        return res.body;
      });
      await step('same key, same body: same booking', async () => {
        const res = await partners.a.book(idempotencyKey, body);
        if (res.status !== 201 || res.body.id !== first.id)
          throw new StepFailed(`HTTP ${res.status} id ${res.body?.id}`);
        if (res.headers.get('idempotent-replayed') !== 'true')
          throw new StepFailed('missing Idempotent-Replayed');
        return { id: res.body.id };
      });
      await step('same key, other body: 422 idempotency_mismatch', async () => {
        const res = await partners.a.book(idempotencyKey, { ...body, partnerReference: 'changed' });
        if (res.status !== 422 || res.body.error.code !== 'idempotency_mismatch')
          throw new StepFailed(`HTTP ${res.status}`);
      });
      await step('cleanup', () => cleanup('a', first.id));
    },

    async 'price-changed'(step) {
      const { offer } = await step('search', () => findOffer());
      // The quoted total plus one cent, computed in integer cents.
      const [units, cents] = offer.total.amount.split('.').map(Number);
      const staleCents = units * 100 + cents + 1;
      const stale = {
        amount: `${Math.floor(staleCents / 100)}.${String(staleCents % 100).padStart(2, '0')}`,
        currency: offer.total.currency,
      };
      const current = await step('expected total + 0.01: 409 price_changed', async () => {
        const res = await partners.a.book(key(), bookingBody(offer, { expectedTotal: stale }));
        if (res.status !== 409 || res.body.error.code !== 'price_changed')
          throw new StepFailed(`HTTP ${res.status}`);
        if (res.body.error.details.currentTotal.amount !== offer.total.amount)
          throw new StepFailed(
            `currentTotal ${JSON.stringify(res.body.error.details.currentTotal)}`,
          );
        return res.body.error.details.currentTotal;
      });
      const booked = await step('book at the current price', async () => {
        const res = await partners.a.book(key(), bookingBody(offer, { expectedTotal: current }));
        if (res.status !== 201) throw new StepFailed(`HTTP ${res.status}`);
        return res.body;
      });
      await step('cleanup', () => cleanup('a', booked.id));
    },

    async reject(step) {
      const found = await step('search', () => findOffer());
      const before = found.offer.available;
      const booked = await step('book with [sim:reject]', async () => {
        const res = await partners.a.book(
          key(),
          bookingBody(found.offer, { specialRequests: 'Quiet room please [sim:reject]' }),
        );
        if (res.status !== 201) throw new StepFailed(`HTTP ${res.status}`);
        return res.body;
      });
      await step('booking.rejected with a reason', async () => {
        const got = await waitFor('a', booked.id, 'booking.rejected', 'rejected');
        const reason = got.body.reason ?? got.body.rejectionReason;
        if (!reason) throw new StepFailed('no reason');
        return { reason };
      });
      await step('availability restored', async () => {
        const again = await sameOffer(partners.a, found);
        if (again?.available !== before)
          throw new StepFailed(`available ${again?.available ?? 0}, expected ${before}`);
        return { available: again.available };
      });
    },

    async race(step) {
      const found = await step('search', () => findOffer());
      const left = found.offer.available;
      const attempts = left + 1;
      const offers = await step('both partners get the offer', async () => {
        const forB = await sameOffer(partners.b, found);
        if (!forB) throw new StepFailed('partner B sees no offer');
        return { a: found.offer, b: forB };
      });
      const results = await step(`${attempts} concurrent bookings for ${left} rooms`, () =>
        Promise.all(
          Array.from({ length: attempts }, async (_, i) => {
            const name = i % 2 === 0 ? 'a' : 'b';
            const res = await partners[name].book(key(), bookingBody(offers[name]));
            return {
              partner: name,
              status: res.status,
              id: res.body?.id,
              code: res.body?.error?.code,
            };
          }),
        ),
      );
      await step('exactly the free rooms were sold; the rest got not_available', async () => {
        const sold = results.filter((r) => r.status === 201);
        const refused = results.filter((r) => r.status === 409 && r.code === 'not_available');
        if (sold.length !== left || refused.length !== attempts - left) {
          throw new StepFailed(
            `sold ${sold.length}, refused ${refused.length}, rooms ${left}: ${JSON.stringify(results.filter((r) => r.status !== 201))}`,
          );
        }
        return { sold: sold.length, refused: refused.length };
      });
      await step('cleanup', async () => {
        for (const r of results.filter((x) => x.status === 201)) await cleanup(r.partner, r.id);
      });
    },

    async isolation(step) {
      const { offer } = await step('search', () => findOffer());
      const booked = await step('partner A books', async () => {
        const res = await partners.a.book(key(), bookingBody(offer));
        if (res.status !== 201) throw new StepFailed(`HTTP ${res.status}`);
        return res.body;
      });
      await step('partner B cannot read it (404)', async () => {
        const res = await partners.b.getBooking(booked.id);
        if (res.status !== 404) throw new StepFailed(`HTTP ${res.status}`);
      });
      await step('partner B cannot cancel it (404)', async () => {
        const res = await partners.b.cancel(key(), booked.id);
        if (res.status !== 404) throw new StepFailed(`HTTP ${res.status}`);
      });
      await step("partner B's list does not include it", async () => {
        const res = await partners.b.listBookings('?limit=100');
        if (res.body.data.some((b) => b.id === booked.id)) throw new StepFailed('listed');
      });
      await step('cleanup', () => cleanup('a', booked.id));
    },
  };

  /** @param {string} name */
  async function run(name) {
    const scenario = scenarios[name];
    if (!scenario) throw Object.assign(new Error(`Unknown scenario ${name}`), { status: 404 });
    const steps = [];
    const step = async (label, work) => {
      try {
        const detail = await work();
        steps.push({ step: label, ok: true, detail: detail ?? null });
        return detail;
      } catch (err) {
        steps.push({ step: label, ok: false, detail: err.message });
        throw err;
      }
    };
    let passed = true;
    try {
      await scenario(step);
    } catch (err) {
      passed = false;
      if (!(err instanceof StepFailed)) log('scenario error', { name, error: err.message });
    }
    log('scenario finished', { name, passed });
    return { name, passed, steps };
  }

  return { run, names: SCENARIOS };
}
