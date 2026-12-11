/**
 * Money is integer minor units (cents) in code, NUMERIC(12,2) in the database
 * and a decimal string plus ISO 4217 code on the wire. Floats never touch money.
 * All supported currencies have two decimals (see DECISIONS.md).
 */

const AMOUNT_PATTERN = /^(\d{1,10})(?:\.(\d{1,2}))?$/;
export const MAX_CENTS = 999_999_999_999;

/**
 * @param {string | { toFixed(digits: number): string }} value decimal string or Prisma Decimal
 * @returns {number} cents
 */
export function toCents(value) {
  // Plain numbers also have toFixed; refusing them keeps floats out of money entirely.
  const text =
    typeof value === 'string' ? value : typeof value === 'object' ? value?.toFixed?.(2) : undefined;
  if (typeof text !== 'string') throw new TypeError('Amount must be a decimal string');
  const match = AMOUNT_PATTERN.exec(text);
  if (!match) throw new TypeError(`Invalid amount: ${text}`);
  const units = Number(match[1]);
  const fraction = Number((match[2] ?? '0').padEnd(2, '0'));
  const cents = units * 100 + fraction;
  if (cents > MAX_CENTS) throw new RangeError(`Amount too large: ${text}`);
  return cents;
}

/**
 * @param {number} cents
 * @returns {string} e.g. "80.00"
 */
export function formatCents(cents) {
  if (!Number.isSafeInteger(cents)) throw new TypeError(`Cents must be an integer: ${cents}`);
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

/**
 * @param {number} cents
 * @param {string} currency
 */
export function money(cents, currency) {
  return { amount: formatCents(cents), currency };
}

/** @param {number[]} values */
export function sumCents(values) {
  return values.reduce((total, value) => total + value, 0);
}

/**
 * percent of an amount, rounded half-up to the cent.
 * @param {number} cents
 * @param {number} percent integer 0..100
 */
export function percentOf(cents, percent) {
  if (!Number.isInteger(percent) || percent < 0) throw new RangeError('percent must be >= 0');
  return Math.floor((cents * percent + 50) / 100);
}
