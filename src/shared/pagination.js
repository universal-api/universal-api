import { validationError } from './errors.js';

export const DEFAULT_LIMIT = 50;
export const MAX_LIMIT = 100;

/**
 * @param {unknown} raw
 */
export function parseLimit(raw) {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_LIMIT;
  const limit = Number(raw);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    throw validationError(`limit must be an integer from 1 to ${MAX_LIMIT}`, {
      fields: [{ path: 'limit', message: `must be 1..${MAX_LIMIT}` }],
    });
  }
  return limit;
}

/**
 * Cursors are opaque base64url JSON. They carry the sort key of the last row.
 * @param {Record<string, unknown>} value
 */
export function encodeCursor(value) {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

/**
 * @param {unknown} raw
 * @returns {Record<string, any> | null}
 */
export function decodeCursor(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  try {
    const value = JSON.parse(Buffer.from(String(raw), 'base64url').toString('utf8'));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {
    // fall through to the validation error
  }
  throw validationError('Invalid cursor', { fields: [{ path: 'cursor', message: 'invalid' }] });
}

/**
 * Keyset pagination on (<field> DESC, id DESC). Returns a Prisma where fragment.
 * @param {Record<string, any> | null} cursor
 * @param {string} [field] timestamp column, createdAt by default
 */
export function newestFirstAfter(cursor, field = 'createdAt') {
  if (!cursor) return {};
  if (
    typeof cursor.c !== 'string' ||
    typeof cursor.i !== 'string' ||
    Number.isNaN(Date.parse(cursor.c))
  ) {
    throw validationError('Invalid cursor', { fields: [{ path: 'cursor', message: 'invalid' }] });
  }
  const at = new Date(cursor.c);
  return { OR: [{ [field]: { lt: at } }, { [field]: at, id: { lt: cursor.i } }] };
}

export const NEWEST_FIRST = [{ createdAt: 'desc' }, { id: 'desc' }];

/**
 * Fetch limit + 1 rows, return a page and the cursor of its last row.
 * @template T
 * @param {T[]} rows
 * @param {number} limit
 * @param {(row: T) => Record<string, unknown>} cursorOf
 */
export function toPage(rows, limit, cursorOf) {
  const hasMore = rows.length > limit;
  const data = hasMore ? rows.slice(0, limit) : rows;
  return { data, nextCursor: hasMore ? encodeCursor(cursorOf(data[data.length - 1])) : null };
}

/** @param {{ createdAt: Date, id: string }} row */
export const createdAtCursor = (row) => ({ c: row.createdAt.toISOString(), i: row.id });
