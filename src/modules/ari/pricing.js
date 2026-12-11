/**
 * Pricing and bookability rules for one room type + rate plan + stay. Pure: the caller loads
 * the rows (search reads them, booking reads them FOR UPDATE) and both get the same answer.
 *
 * Rules:
 * - Occupancy per room: adults <= maxAdults, children <= maxChildren,
 *   adults + children <= maxOccupancy. Children do not change the price.
 * - Every night of the stay needs availability >= rooms.
 * - Every night needs a rate for exactly `adults` adults. Price = sum of nightly rates x rooms
 *   (D9: the hotel's net price, unchanged).
 * - Restrictions: no night closed; arrival night not closed to arrival; the check-out date not
 *   closed to departure; minStay/maxStay of the arrival night bound the length of stay.
 *   A missing restriction row means open.
 * - Cancellation: free until `freeUntilDaysBefore` days before check-in (hotel-local date);
 *   after that the penalty is the first N nights (x rooms) or a percentage of the total.
 */
import { addDays, datesInRange } from '../../shared/dates.js';
import { percentOf, sumCents, toCents } from '../../shared/money.js';

export const MAX_NIGHTS = 30;

/** Reasons a combination is not bookable; used in `not_available` details. */
export const REASON = Object.freeze({
  occupancy: 'occupancy_exceeded',
  availability: 'no_availability',
  rate: 'no_rate',
  closed: 'closed',
  closedToArrival: 'closed_to_arrival',
  closedToDeparture: 'closed_to_departure',
  minStay: 'min_stay',
  maxStay: 'max_stay',
});

/** Stay nights: check-in up to the night before check-out. */
export function nightsOf(checkIn, checkOut) {
  return datesInRange(checkIn, addDays(checkOut, -1));
}

/**
 * @param {{ maxAdults: number, maxChildren: number, maxOccupancy: number }} roomType
 * @param {number} adults
 * @param {number} children
 */
export function fitsOccupancy(roomType, adults, children) {
  return (
    adults <= roomType.maxAdults &&
    children <= roomType.maxChildren &&
    adults + children <= roomType.maxOccupancy
  );
}

/**
 * Cancellation terms for a priced stay.
 * @param {{ freeUntilDaysBefore: number | null, penalty: { type: 'nights' | 'percent', value: number } }} policy
 * @param {string} checkIn
 * @param {number[]} nightlyCents per room
 * @param {number} rooms
 * @param {number} totalCents
 */
export function cancellationTerms(policy, checkIn, nightlyCents, rooms, totalCents) {
  const { type, value } = policy.penalty;
  const amountCents =
    type === 'nights'
      ? sumCents(nightlyCents.slice(0, Math.min(value, nightlyCents.length))) * rooms
      : percentOf(totalCents, value);
  return {
    freeUntil:
      policy.freeUntilDaysBefore === null || policy.freeUntilDaysBefore === undefined
        ? null
        : addDays(checkIn, -policy.freeUntilDaysBefore),
    penalty: { type, value, amountCents: Math.min(amountCents, totalCents) },
  };
}

/**
 * Decide whether a combination is bookable and price it.
 * @param {{
 *   roomType: { maxAdults: number, maxChildren: number, maxOccupancy: number },
 *   ratePlan: { cancellationPolicy: any },
 *   checkIn: string, checkOut: string, adults: number, children: number, rooms: number,
 *   nights?: string[],                            // precomputed nightsOf(checkIn, checkOut)
 *   availability: Map<string, number>,           // date -> rooms left
 *   rates: Map<string, string | number>,          // date -> amount ("80.00") for `adults`
 *   restrictions: Map<string, { closed: boolean, closedToArrival: boolean,
 *     closedToDeparture: boolean, minStay: number | null, maxStay: number | null }>,
 * }} input
 * @returns {{ ok: false, reason: string, date?: string } |
 *   { ok: true, available: number, nightly: Array<{ date: string, cents: number }>,
 *     totalCents: number, cancellation: ReturnType<typeof cancellationTerms> }}
 */
export function evaluateStay(input) {
  const { roomType, checkIn, checkOut, adults, children, rooms } = input;
  if (!fitsOccupancy(roomType, adults, children)) return { ok: false, reason: REASON.occupancy };

  const nights = input.nights ?? nightsOf(checkIn, checkOut);
  const arrival = input.restrictions.get(checkIn);
  if (arrival?.closedToArrival) return { ok: false, reason: REASON.closedToArrival, date: checkIn };
  if (arrival?.minStay && nights.length < arrival.minStay) {
    return { ok: false, reason: REASON.minStay, date: checkIn };
  }
  if (arrival?.maxStay && nights.length > arrival.maxStay) {
    return { ok: false, reason: REASON.maxStay, date: checkIn };
  }
  if (input.restrictions.get(checkOut)?.closedToDeparture) {
    return { ok: false, reason: REASON.closedToDeparture, date: checkOut };
  }

  let available = Infinity;
  const nightly = [];
  for (const date of nights) {
    if (input.restrictions.get(date)?.closed) return { ok: false, reason: REASON.closed, date };
    const count = input.availability.get(date) ?? 0;
    if (count < rooms) return { ok: false, reason: REASON.availability, date };
    available = Math.min(available, count);
    const amount = input.rates.get(date);
    if (amount === undefined) return { ok: false, reason: REASON.rate, date };
    nightly.push({ date, cents: toCents(String(amount)) });
  }

  const perRoom = sumCents(nightly.map((night) => night.cents));
  const totalCents = perRoom * rooms;
  return {
    ok: true,
    available,
    nightly,
    totalCents,
    cancellation: cancellationTerms(
      input.ratePlan.cancellationPolicy,
      checkIn,
      nightly.map((night) => night.cents),
      rooms,
      totalCents,
    ),
  };
}
