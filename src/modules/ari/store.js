/**
 * Bulk ARI writes. Each kind is one INSERT ... SELECT FROM unnest(...) per chunk with
 * ON CONFLICT ... DO UPDATE ... WHERE stored.source_updated_at <= EXCLUDED.source_updated_at,
 * so an older message never overwrites newer data ("newer wins"). Rows written count as
 * applied; rows refused by the WHERE count as skipped.
 */
import { Prisma } from '../../shared/db.js';
import { expandAvailability, expandRates, expandRestrictions } from './expand.js';

const CHUNK = 20_000;

function chunks(rows) {
  const result = [];
  for (let i = 0; i < rows.length; i += CHUNK) result.push(rows.slice(i, i + CHUNK));
  return result;
}

/**
 * @param {import('@prisma/client').Prisma.TransactionClient} tx
 * @param {Array<{ roomTypeId: string, date: string, count: number }>} rows
 * @param {Date} sentAt
 */
async function writeAvailability(tx, rows, sentAt) {
  let applied = 0;
  for (const part of chunks(rows)) {
    applied += await tx.$executeRaw`
      INSERT INTO availability AS stored (room_type_id, date, count, source_updated_at, updated_at)
      SELECT i.room_type_id, i.date, i.count, ${sentAt}::timestamptz, now()
      FROM unnest(
        ${part.map((r) => r.roomTypeId)}::text[],
        ${part.map((r) => r.date)}::date[],
        ${part.map((r) => r.count)}::int[]
      ) AS i(room_type_id, date, count)
      ON CONFLICT (room_type_id, date) DO UPDATE
        SET count = EXCLUDED.count,
            source_updated_at = EXCLUDED.source_updated_at,
            updated_at = EXCLUDED.updated_at
        WHERE stored.source_updated_at <= EXCLUDED.source_updated_at`;
  }
  return applied;
}

async function writeRates(tx, rows, sentAt) {
  let applied = 0;
  for (const part of chunks(rows)) {
    applied += await tx.$executeRaw`
      INSERT INTO rates AS stored
        (room_type_id, rate_plan_id, date, adults, amount, source_updated_at, updated_at)
      SELECT i.room_type_id, i.rate_plan_id, i.date, i.adults, i.amount, ${sentAt}::timestamptz, now()
      FROM unnest(
        ${part.map((r) => r.roomTypeId)}::text[],
        ${part.map((r) => r.ratePlanId)}::text[],
        ${part.map((r) => r.date)}::date[],
        ${part.map((r) => r.adults)}::int[],
        ${part.map((r) => r.amount)}::numeric[]
      ) AS i(room_type_id, rate_plan_id, date, adults, amount)
      ON CONFLICT (room_type_id, rate_plan_id, date, adults) DO UPDATE
        SET amount = EXCLUDED.amount,
            source_updated_at = EXCLUDED.source_updated_at,
            updated_at = EXCLUDED.updated_at
        WHERE stored.source_updated_at <= EXCLUDED.source_updated_at`;
  }
  return applied;
}

/**
 * Omitted restriction fields keep their stored value. Presence is sent as explicit flags,
 * never inferred from null (maxStay: null means "clear the maximum"). The merge with the
 * stored row happens in the SELECT; the property advisory lock held by the caller keeps
 * that read consistent with the write.
 */
async function writeRestrictions(tx, rows, sentAt) {
  let applied = 0;
  const has = (row, field) => row.fields[field] !== undefined;
  const value = (row, field, fallback) => (has(row, field) ? row.fields[field] : fallback);

  for (const part of chunks(rows)) {
    applied += await tx.$executeRaw`
      INSERT INTO restrictions AS stored
        (room_type_id, rate_plan_id, date, closed, closed_to_arrival, closed_to_departure,
         min_stay, max_stay, source_updated_at, updated_at)
      SELECT i.room_type_id, i.rate_plan_id, i.date,
        CASE WHEN i.has_closed THEN i.closed ELSE COALESCE(cur.closed, false) END,
        CASE WHEN i.has_cta THEN i.cta ELSE COALESCE(cur.closed_to_arrival, false) END,
        CASE WHEN i.has_ctd THEN i.ctd ELSE COALESCE(cur.closed_to_departure, false) END,
        CASE WHEN i.has_min_stay THEN i.min_stay ELSE cur.min_stay END,
        CASE WHEN i.has_max_stay THEN i.max_stay ELSE cur.max_stay END,
        ${sentAt}::timestamptz, now()
      FROM unnest(
        ${part.map((r) => r.roomTypeId)}::text[],
        ${part.map((r) => r.ratePlanId)}::text[],
        ${part.map((r) => r.date)}::date[],
        ${part.map((r) => has(r, 'closed'))}::boolean[],
        ${part.map((r) => value(r, 'closed', false))}::boolean[],
        ${part.map((r) => has(r, 'closedToArrival'))}::boolean[],
        ${part.map((r) => value(r, 'closedToArrival', false))}::boolean[],
        ${part.map((r) => has(r, 'closedToDeparture'))}::boolean[],
        ${part.map((r) => value(r, 'closedToDeparture', false))}::boolean[],
        ${part.map((r) => has(r, 'minStay'))}::boolean[],
        ${part.map((r) => value(r, 'minStay', null))}::int[],
        ${part.map((r) => has(r, 'maxStay'))}::boolean[],
        ${part.map((r) => value(r, 'maxStay', null))}::int[]
      ) AS i(room_type_id, rate_plan_id, date, has_closed, closed, has_cta, cta, has_ctd, ctd,
             has_min_stay, min_stay, has_max_stay, max_stay)
      LEFT JOIN restrictions cur
        ON cur.room_type_id = i.room_type_id
       AND cur.rate_plan_id = i.rate_plan_id
       AND cur.date = i.date
      ON CONFLICT (room_type_id, rate_plan_id, date) DO UPDATE
        SET closed = EXCLUDED.closed,
            closed_to_arrival = EXCLUDED.closed_to_arrival,
            closed_to_departure = EXCLUDED.closed_to_departure,
            min_stay = EXCLUDED.min_stay,
            max_stay = EXCLUDED.max_stay,
            source_updated_at = EXCLUDED.source_updated_at,
            updated_at = EXCLUDED.updated_at
        WHERE stored.source_updated_at <= EXCLUDED.source_updated_at`;
  }
  return applied;
}

/**
 * Apply one ARI message whose codes are already mapped to internal ids.
 * @param {import('@prisma/client').Prisma.TransactionClient} tx
 * @param {{ sentAt: Date,
 *   availability: import('./expand.js').AvailabilityInput[],
 *   rates: import('./expand.js').RateInput[],
 *   restrictions: import('./expand.js').RestrictionInput[] }} message
 * @returns {Promise<{ applied: number, skipped: number }>}
 */
export async function applyAri(tx, message) {
  const availability = expandAvailability(message.availability);
  const rates = expandRates(message.rates);
  const restrictions = expandRestrictions(message.restrictions);
  const total = availability.length + rates.length + restrictions.length;

  const applied =
    (await writeAvailability(tx, availability, message.sentAt)) +
    (await writeRates(tx, rates, message.sentAt)) +
    (await writeRestrictions(tx, restrictions, message.sentAt));

  return { applied, skipped: total - applied };
}

/**
 * Horizon: the last date for which every active room type has availability, i.e. the
 * smallest of their latest availability dates. Null if any active room type has none.
 * @param {import('@prisma/client').Prisma.TransactionClient} tx
 * @param {string[]} roomTypeIds active room types of the property
 * @returns {Promise<string | null>}
 */
export async function computeHorizon(tx, roomTypeIds) {
  if (roomTypeIds.length === 0) return null;
  const [row] = await tx.$queryRaw(Prisma.sql`
    SELECT CASE WHEN bool_or(last_date IS NULL) THEN NULL ELSE MIN(last_date) END::text AS horizon
    FROM (
      SELECT rt.id, MAX(a.date) AS last_date
      FROM unnest(${roomTypeIds}::text[]) AS rt(id)
      LEFT JOIN availability a ON a.room_type_id = rt.id
      GROUP BY rt.id
    ) per_room_type`);
  return row?.horizon ?? null;
}

/**
 * Soft hold: take `delta` rooms (negative) or give them back (positive) on every night of a
 * stay. `source_updated_at` is left alone, so the channel manager's next message for those
 * nights still wins and becomes the truth again. Counts never go below 0.
 * @param {import('@prisma/client').Prisma.TransactionClient} tx
 * @param {string} roomTypeId
 * @param {string} checkIn
 * @param {string} checkOut
 * @param {number} delta
 */
export async function adjustAvailability(tx, roomTypeId, checkIn, checkOut, delta) {
  return tx.$executeRaw`
    UPDATE availability
    SET count = GREATEST(count + ${delta}, 0), updated_at = now()
    WHERE room_type_id = ${roomTypeId} AND date >= ${checkIn}::date AND date < ${checkOut}::date`;
}
