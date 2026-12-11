import { describe, expect, it } from 'vitest';
import { evaluateStay, REASON, nightsOf } from '../../src/modules/ari/pricing.js';
import { signOffer, verifyOffer } from '../../src/modules/ari/offers.js';

const ROOM = { maxAdults: 2, maxChildren: 1, maxOccupancy: 3 };
const FLEX = {
  cancellationPolicy: { freeUntilDaysBefore: 3, penalty: { type: 'nights', value: 1 } },
};
const NON_REF = {
  cancellationPolicy: { freeUntilDaysBefore: null, penalty: { type: 'percent', value: 100 } },
};

const STAY = { checkIn: '2027-06-15', checkOut: '2027-06-18' }; // 3 nights

function input(overrides = {}) {
  const nights = nightsOf(STAY.checkIn, STAY.checkOut);
  return {
    roomType: ROOM,
    ratePlan: FLEX,
    ...STAY,
    adults: 2,
    children: 0,
    rooms: 1,
    availability: new Map(nights.map((date) => [date, 5])),
    rates: new Map([
      ['2027-06-15', '80.00'],
      ['2027-06-16', '90.50'],
      ['2027-06-17', '100.00'],
    ]),
    restrictions: new Map(),
    ...overrides,
  };
}

const restriction = (fields) => ({
  closed: false,
  closedToArrival: false,
  closedToDeparture: false,
  minStay: null,
  maxStay: null,
  ...fields,
});

describe('evaluateStay', () => {
  it('prices a stay per night, times rooms, with the lowest availability', () => {
    const result = evaluateStay(
      input({
        rooms: 2,
        availability: new Map([
          ['2027-06-15', 5],
          ['2027-06-16', 2],
          ['2027-06-17', 4],
        ]),
      }),
    );
    expect(result.ok).toBe(true);
    expect(result.nightly).toEqual([
      { date: '2027-06-15', cents: 8000 },
      { date: '2027-06-16', cents: 9050 },
      { date: '2027-06-17', cents: 10000 },
    ]);
    expect(result.totalCents).toBe(2 * 27050);
    expect(result.available).toBe(2);
  });

  it('applies occupancy limits; children count but do not change the price', () => {
    expect(evaluateStay(input({ adults: 3 })).reason).toBe(REASON.occupancy);
    expect(evaluateStay(input({ children: 2, adults: 1 })).reason).toBe(REASON.occupancy);
    const withChild = evaluateStay(input({ adults: 2, children: 1 }));
    expect(withChild.ok).toBe(true);
    expect(withChild.totalCents).toBe(27050);
    const tight = { maxAdults: 2, maxChildren: 2, maxOccupancy: 3 };
    expect(evaluateStay(input({ roomType: tight, adults: 2, children: 2 })).reason).toBe(
      REASON.occupancy,
    );
  });

  it('needs availability for every night and enough rooms', () => {
    const gap = input();
    gap.availability.delete('2027-06-16');
    expect(evaluateStay(gap)).toMatchObject({
      ok: false,
      reason: REASON.availability,
      date: '2027-06-16',
    });
    const zero = input();
    zero.availability.set('2027-06-17', 0);
    expect(evaluateStay(zero).reason).toBe(REASON.availability);
    expect(evaluateStay(input({ rooms: 6 })).reason).toBe(REASON.availability);
  });

  it('needs a rate for every night', () => {
    const noRate = input();
    noRate.rates.delete('2027-06-17');
    expect(evaluateStay(noRate)).toMatchObject({
      ok: false,
      reason: REASON.rate,
      date: '2027-06-17',
    });
  });

  it('applies closed, closed to arrival and closed to departure on the right dates', () => {
    const closed = (date, fields) =>
      evaluateStay(input({ restrictions: new Map([[date, restriction(fields)]]) }));
    expect(closed('2027-06-16', { closed: true }).reason).toBe(REASON.closed);
    // The check-out date is not a stay night: closing it does not block the stay.
    expect(closed('2027-06-18', { closed: true }).ok).toBe(true);
    expect(closed('2027-06-15', { closedToArrival: true }).reason).toBe(REASON.closedToArrival);
    expect(closed('2027-06-16', { closedToArrival: true }).ok).toBe(true);
    expect(closed('2027-06-18', { closedToDeparture: true }).reason).toBe(REASON.closedToDeparture);
    expect(closed('2027-06-17', { closedToDeparture: true }).ok).toBe(true);
  });

  it('uses minStay and maxStay of the arrival night only', () => {
    const on = (date, fields) =>
      evaluateStay(input({ restrictions: new Map([[date, restriction(fields)]]) }));
    expect(on('2027-06-15', { minStay: 4 }).reason).toBe(REASON.minStay);
    expect(on('2027-06-15', { minStay: 3 }).ok).toBe(true);
    expect(on('2027-06-16', { minStay: 5 }).ok).toBe(true);
    expect(on('2027-06-15', { maxStay: 2 }).reason).toBe(REASON.maxStay);
    expect(on('2027-06-15', { maxStay: 3 }).ok).toBe(true);
  });

  it('computes cancellation terms: first nights penalty and free-until date', () => {
    const result = evaluateStay(input({ rooms: 2 }));
    expect(result.cancellation).toEqual({
      freeUntil: '2027-06-12',
      penalty: { type: 'nights', value: 1, amountCents: 16000 },
    });
  });

  it('computes cancellation terms: percentage, non-refundable', () => {
    const result = evaluateStay(input({ ratePlan: NON_REF }));
    expect(result.cancellation).toEqual({
      freeUntil: null,
      penalty: { type: 'percent', value: 100, amountCents: 27050 },
    });
    const half = evaluateStay(
      input({
        ratePlan: {
          cancellationPolicy: { freeUntilDaysBefore: 0, penalty: { type: 'percent', value: 33 } },
        },
      }),
    );
    // 33% of 270.50 = 89.265 -> 89.27 (half up)
    expect(half.cancellation).toEqual({
      freeUntil: '2027-06-15',
      penalty: { type: 'percent', value: 33, amountCents: 8927 },
    });
  });

  it('caps a nights penalty at the stay length', () => {
    const result = evaluateStay(
      input({
        ratePlan: {
          cancellationPolicy: { freeUntilDaysBefore: 1, penalty: { type: 'nights', value: 10 } },
        },
      }),
    );
    expect(result.cancellation.penalty.amountCents).toBe(27050);
  });
});

describe('offer tokens', () => {
  const offer = {
    propertyId: 'prop_1',
    roomTypeId: 'rt_1',
    ratePlanId: 'rp_1',
    checkIn: '2027-06-15',
    checkOut: '2027-06-18',
    adults: 2,
    childAges: [4],
    rooms: 1,
    totalCents: 27050,
    currency: 'USD',
  };
  const at = new Date('2027-06-01T10:00:00Z');

  it('round-trips and expires after the TTL (30 minutes)', () => {
    const { offerId, expiresAt } = signOffer(offer, at);
    expect(expiresAt.toISOString()).toBe('2027-06-01T10:30:00.000Z');
    expect(verifyOffer(offerId, new Date('2027-06-01T10:29:59Z'))).toMatchObject(offer);
    expect(() => verifyOffer(offerId, new Date('2027-06-01T10:30:00Z'))).toThrow(
      expect.objectContaining({ code: 'offer_expired' }),
    );
  });

  it('rejects tampered, truncated and foreign tokens', () => {
    const { offerId } = signOffer(offer, at);
    const [body, signature] = offerId.split('.');
    const forged = Buffer.from(
      JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url').toString()), t: 1 }),
    ).toString('base64url');
    for (const bad of [
      `${forged}.${signature}`,
      body,
      `${body}.`,
      `${body}.${signature}.x`,
      'x.y',
      '',
    ]) {
      expect(() => verifyOffer(bad, at)).toThrow(
        expect.objectContaining({ code: 'validation_error' }),
      );
    }
  });
});
