/**
 * Stay dates are plain 'YYYY-MM-DD' strings in the hotel's local calendar.
 * Arithmetic is done on UTC midnights so no host time zone can shift a day.
 */
import { now } from './clock.js';

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_MS = 86_400_000;

/** @param {unknown} value */
export function isValidDate(value) {
  if (typeof value !== 'string') return false;
  const match = DATE_PATTERN.exec(value);
  if (!match) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
}

/** @param {string} value */
function toUtcMs(value) {
  if (!isValidDate(value)) throw new RangeError(`Invalid date: ${value}`);
  return Date.parse(`${value}T00:00:00.000Z`);
}

/** @param {number} ms */
function fromUtcMs(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * @param {string} date
 * @param {number} days
 */
export function addDays(date, days) {
  return fromUtcMs(toUtcMs(date) + days * DAY_MS);
}

/** Whole days from a to b (b - a). */
export function daysBetween(a, b) {
  return Math.round((toUtcMs(b) - toUtcMs(a)) / DAY_MS);
}

/**
 * Every date from `from` to `to`, both included.
 * @param {string} from
 * @param {string} to
 */
export function datesInRange(from, to) {
  const result = [];
  for (let ms = toUtcMs(from), end = toUtcMs(to); ms <= end; ms += DAY_MS) {
    result.push(fromUtcMs(ms));
  }
  return result;
}

/** Nights of a stay: check-in up to the day before check-out. */
export function stayNights(checkIn, checkOut) {
  if (daysBetween(checkIn, checkOut) < 1) return [];
  return datesInRange(checkIn, addDays(checkOut, -1));
}

/** @param {string} timeZone */
export function isValidTimeZone(timeZone) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

/** Formatters are costly to build; one per time zone is kept (there are a few hundred). */
const dayFormatters = new Map();
function dayFormatter(timeZone) {
  let formatter = dayFormatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    dayFormatters.set(timeZone, formatter);
  }
  return formatter;
}

/**
 * The calendar date at `at` in an IANA time zone.
 * @param {string} timeZone
 * @param {Date} [at]
 */
export function todayIn(timeZone, at = now()) {
  const parts = dayFormatter(timeZone).formatToParts(at);
  const get = (type) => parts.find((part) => part.type === type).value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/** 'YYYY-MM-DD' to the Date Prisma expects for a DATE column. */
export function toDbDate(date) {
  return new Date(toUtcMs(date));
}

/** A DATE column value (UTC midnight) back to 'YYYY-MM-DD'. */
export function fromDbDate(value) {
  if (value === null || value === undefined) return null;
  return value.toISOString().slice(0, 10);
}

/** @param {Date | null | undefined} value */
export function toIso(value) {
  return value ? value.toISOString() : null;
}
