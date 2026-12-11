/**
 * Deterministic ARI. Values for a date come from a PRNG seeded by hotel, room type and the
 * Monday of that date's week, so the same date always gives the same numbers. Season and
 * weekend factors give realistic ranges. Consecutive equal nights are compressed to ranges.
 */
import { createHash } from 'node:crypto';

const DAY_MS = 86_400_000;

export function addDays(date, days) {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

export function todayIn(timeZone, at = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(at);
}

export function datesBetween(from, to) {
  const dates = [];
  for (let date = from; date <= to; date = addDays(date, 1)) dates.push(date);
  return dates;
}

function weekStart(date) {
  const weekday = (new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7; // Monday = 0
  return addDays(date, -weekday);
}

/** mulberry32 seeded from a SHA-256 of the key. */
function prng(key) {
  let seed = createHash('sha256').update(key).digest().readUInt32LE(0);
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function seasonFactor(date) {
  const month = Number(date.slice(5, 7));
  if (month >= 6 && month <= 8) return 1.3;
  if (month === 12 || month === 1) return 1.1;
  return 1;
}

function weekendFactor(date) {
  const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
  return weekday === 5 || weekday === 6 ? 1.15 : 1;
}

/** Rooms on sale for a date before any booking or override: never 0, so searches find rooms. */
export function baseAvailability(hotel, roomType, date) {
  const random = prng(`${hotel.propertyCode}|${roomType.roomTypeCode}|${weekStart(date)}|avail`);
  const inventory = roomType.sim.inventory;
  return Math.max(1, Math.round(inventory * (0.5 + 0.5 * random())));
}

/** Whole-unit price per night for a number of adults. */
export function basePrice(hotel, roomType, ratePlan, date, adults) {
  const random = prng(`${hotel.propertyCode}|${roomType.roomTypeCode}|${weekStart(date)}|price`);
  const variation = 0.9 + 0.2 * random();
  const occupancy = 1 - 0.15 * (roomType.maxAdults - adults);
  const value =
    roomType.sim.basePrice *
    ratePlan.sim.priceFactor *
    seasonFactor(date) *
    weekendFactor(date) *
    variation *
    occupancy;
  return `${Math.max(1, Math.round(value))}.00`;
}

/**
 * Group consecutive dates with an equal value into { dateFrom, dateTo, value } ranges.
 * @param {string[]} dates sorted, consecutive
 * @param {(date: string) => unknown} valueOf
 */
export function compress(dates, valueOf) {
  const ranges = [];
  for (const date of dates) {
    const value = valueOf(date);
    const last = ranges[ranges.length - 1];
    if (
      last &&
      JSON.stringify(last.value) === JSON.stringify(value) &&
      addDays(last.dateTo, 1) === date
    ) {
      last.dateTo = date;
    } else {
      ranges.push({ dateFrom: date, dateTo: date, value });
    }
  }
  return ranges;
}

/** Strip simulation-only fields before sending to the Universal API. */
export function publicProduct(hotel) {
  const { roomTypes, ratePlans, ...property } = hotel;
  return {
    property,
    roomTypes: roomTypes.map(({ sim: _sim, ...roomType }) => roomType),
    ratePlans: ratePlans.map(({ sim: _sim, ...ratePlan }) => ratePlan),
  };
}
