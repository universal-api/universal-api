/**
 * Turn ARI items (date ranges, mapped to internal ids) into one row per night.
 * Pure functions: no database, easy to unit test.
 *
 * Inside one message a later item wins over an earlier one for the same key; restriction
 * items merge field by field, because omitted fields mean "unchanged".
 */
import { datesInRange } from '../../shared/dates.js';
import { toCents, formatCents } from '../../shared/money.js';

/**
 * @typedef {{ roomTypeId: string, dateFrom: string, dateTo: string, count: number }} AvailabilityInput
 * @typedef {{ roomTypeId: string, ratePlanId: string, dateFrom: string, dateTo: string,
 *   prices: Array<{ adults: number, amount: string }> }} RateInput
 * @typedef {{ roomTypeId: string, ratePlanId: string, dateFrom: string, dateTo: string,
 *   closed?: boolean, closedToArrival?: boolean, closedToDeparture?: boolean,
 *   minStay?: number | null, maxStay?: number | null }} RestrictionInput
 */

/** @param {AvailabilityInput[]} items */
export function expandAvailability(items) {
  const rows = new Map();
  for (const item of items) {
    for (const date of datesInRange(item.dateFrom, item.dateTo)) {
      rows.set(`${item.roomTypeId}|${date}`, {
        roomTypeId: item.roomTypeId,
        date,
        count: item.count,
      });
    }
  }
  return [...rows.values()];
}

/** @param {RateInput[]} items */
export function expandRates(items) {
  const rows = new Map();
  for (const item of items) {
    for (const date of datesInRange(item.dateFrom, item.dateTo)) {
      for (const price of item.prices) {
        rows.set(`${item.roomTypeId}|${item.ratePlanId}|${date}|${price.adults}`, {
          roomTypeId: item.roomTypeId,
          ratePlanId: item.ratePlanId,
          date,
          adults: price.adults,
          // Normalised through cents: "80" and "80.00" store the same value.
          amount: formatCents(toCents(price.amount)),
        });
      }
    }
  }
  return [...rows.values()];
}

export const RESTRICTION_FIELDS = Object.freeze([
  'closed',
  'closedToArrival',
  'closedToDeparture',
  'minStay',
  'maxStay',
]);

/**
 * @param {RestrictionInput[]} items
 * @returns {Array<{ roomTypeId: string, ratePlanId: string, date: string,
 *   fields: Partial<Record<typeof RESTRICTION_FIELDS[number], boolean | number | null>> }>}
 */
export function expandRestrictions(items) {
  const rows = new Map();
  for (const item of items) {
    const present = RESTRICTION_FIELDS.filter((field) => item[field] !== undefined);
    for (const date of datesInRange(item.dateFrom, item.dateTo)) {
      const key = `${item.roomTypeId}|${item.ratePlanId}|${date}`;
      const row = rows.get(key) ?? {
        roomTypeId: item.roomTypeId,
        ratePlanId: item.ratePlanId,
        date,
        fields: {},
      };
      for (const field of present) row.fields[field] = item[field];
      rows.set(key, row);
    }
  }
  return [...rows.values()];
}
