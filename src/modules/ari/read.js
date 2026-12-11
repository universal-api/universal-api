/**
 * ARI reads for search, the ARI calendar and booking. Three indexed range queries, one per
 * table, for any number of room types; never one query per hotel or per night.
 */
import { Prisma, prisma } from '../../shared/db.js';
import { addDays, datesInRange } from '../../shared/dates.js';

/**
 * Stay data for many room types at once, aggregated in SQL to one row per room type (or room
 * type + rate plan) with values in date order. Moving ~2,000 rows instead of ~50,000 for a
 * 50-hotel search is what keeps search fast; the rules themselves stay in pricing.js.
 *
 * Restrictions are reduced to what the rules read: the first closed stay night, the arrival
 * night's closed-to-arrival / minStay / maxStay and the check-out date's closed-to-departure.
 *
 * @param {{ roomTypeIds: string[], checkIn: string, checkOut: string, adults: number }} query
 * @param {import('@prisma/client').Prisma.TransactionClient} [db] inside a transaction the
 *   queries run one after another on its connection
 * @returns {Promise<{
 *   availability: Map<string, { byDate: Map<string, number>, updatedAtMs: number }>,
 *   rates: Map<string, { byDate: Map<string, string>, updatedAtMs: number }>,
 *   restrictions: Map<string, { byDate: Map<string, object>, updatedAtMs: number }>,
 * }>} rates and restrictions keyed by `${roomTypeId}|${ratePlanId}`
 */
export async function loadStayRows(query, db = prisma) {
  const { roomTypeIds, checkIn, checkOut, adults } = query;
  const result = { availability: new Map(), rates: new Map(), restrictions: new Map() };
  if (roomTypeIds.length === 0) return result;

  // Grouping uses the "C" collation (ids are ASCII) to avoid locale-aware sorting. Values
  // travel as one "offset=value,offset=value" string per group (offset = days from check-in),
  // which is far cheaper to decode than array columns; updatedAt as epoch milliseconds.
  const availabilitySql = Prisma.sql`
    SELECT room_type_id COLLATE "C" AS "roomTypeId",
           string_agg((date - ${checkIn}::date) || '=' || count, ',') AS "values",
           (extract(epoch FROM max(updated_at)) * 1000)::float8 AS "updatedAtMs"
    FROM availability
    WHERE room_type_id = ANY(${roomTypeIds}::text[])
      AND date >= ${checkIn}::date AND date < ${checkOut}::date
    GROUP BY 1`;
  const ratesSql = Prisma.sql`
    SELECT room_type_id COLLATE "C" AS "roomTypeId", rate_plan_id COLLATE "C" AS "ratePlanId",
           string_agg((date - ${checkIn}::date) || '=' || amount, ',') AS "values",
           (extract(epoch FROM max(updated_at)) * 1000)::float8 AS "updatedAtMs"
    FROM rates
    WHERE room_type_id = ANY(${roomTypeIds}::text[]) AND adults = ${adults}
      AND date >= ${checkIn}::date AND date < ${checkOut}::date
    GROUP BY 1, 2`;
  const restrictionsSql = Prisma.sql`
    SELECT room_type_id COLLATE "C" AS "roomTypeId", rate_plan_id COLLATE "C" AS "ratePlanId",
           (min(date) FILTER (WHERE closed AND date < ${checkOut}::date))::text AS "firstClosed",
           coalesce(bool_or(closed_to_arrival) FILTER (WHERE date = ${checkIn}::date), false)
             AS "closedToArrival",
           max(min_stay) FILTER (WHERE date = ${checkIn}::date) AS "minStay",
           max(max_stay) FILTER (WHERE date = ${checkIn}::date) AS "maxStay",
           coalesce(bool_or(closed_to_departure) FILTER (WHERE date = ${checkOut}::date), false)
             AS "closedToDeparture",
           (extract(epoch FROM max(updated_at)) * 1000)::float8 AS "updatedAtMs"
    FROM restrictions
    WHERE room_type_id = ANY(${roomTypeIds}::text[])
      AND date >= ${checkIn}::date AND date <= ${checkOut}::date
    GROUP BY 1, 2`;

  const [availabilityRows, rateRows, restrictionRows] =
    db === prisma
      ? await Promise.all([
          db.$queryRaw(availabilitySql),
          db.$queryRaw(ratesSql),
          db.$queryRaw(restrictionsSql),
        ])
      : [
          await db.$queryRaw(availabilitySql),
          await db.$queryRaw(ratesSql),
          await db.$queryRaw(restrictionsSql),
        ];

  const nights = datesInRange(checkIn, addDays(checkOut, -1));
  const decode = (values, parse) => {
    const byDate = new Map();
    for (const pair of values.split(',')) {
      const at = pair.indexOf('=');
      byDate.set(nights[Number(pair.slice(0, at))], parse(pair.slice(at + 1)));
    }
    return byDate;
  };
  for (const row of availabilityRows) {
    result.availability.set(row.roomTypeId, {
      byDate: decode(row.values, Number),
      updatedAtMs: row.updatedAtMs,
    });
  }
  for (const row of rateRows) {
    result.rates.set(`${row.roomTypeId}|${row.ratePlanId}`, {
      byDate: decode(row.values, String),
      updatedAtMs: row.updatedAtMs,
    });
  }
  for (const row of restrictionRows) {
    const byDate = new Map();
    const at = (date) => byDate.get(date) ?? byDate.set(date, {}).get(date);
    if (row.firstClosed) at(row.firstClosed).closed = true;
    Object.assign(at(checkIn), {
      closedToArrival: row.closedToArrival,
      minStay: row.minStay,
      maxStay: row.maxStay,
    });
    at(checkOut).closedToDeparture = row.closedToDeparture;
    result.restrictions.set(`${row.roomTypeId}|${row.ratePlanId}`, {
      byDate,
      updatedAtMs: row.updatedAtMs,
    });
  }
  return result;
}

/**
 * Lock the availability rows of one room type for a stay, in date order, so concurrent
 * bookings of the same nights queue instead of overselling.
 * @param {import('@prisma/client').Prisma.TransactionClient} tx
 */
export async function lockStayAvailability(tx, roomTypeId, checkIn, checkOut) {
  await tx.$queryRaw`
    SELECT date FROM availability
    WHERE room_type_id = ${roomTypeId} AND date >= ${checkIn}::date AND date < ${checkOut}::date
    ORDER BY date
    FOR UPDATE`;
}

/**
 * Full calendar rows for a date range (all adult counts), for GET /properties/{id}/ari.
 * @param {string[]} roomTypeIds
 * @param {string} from
 * @param {string} to inclusive
 */
export async function loadCalendarRows(roomTypeIds, from, to) {
  if (roomTypeIds.length === 0) return { availability: [], rates: [], restrictions: [] };
  const [availability, rates, restrictions] = await Promise.all([
    prisma.$queryRaw`
      SELECT room_type_id AS "roomTypeId", date::text AS date, count
      FROM availability
      WHERE room_type_id = ANY(${roomTypeIds}::text[]) AND date BETWEEN ${from}::date AND ${to}::date
      ORDER BY room_type_id, date`,
    prisma.$queryRaw`
      SELECT room_type_id AS "roomTypeId", rate_plan_id AS "ratePlanId", date::text AS date,
             adults, amount::text AS amount
      FROM rates
      WHERE room_type_id = ANY(${roomTypeIds}::text[]) AND date BETWEEN ${from}::date AND ${to}::date
      ORDER BY room_type_id, rate_plan_id, date, adults`,
    prisma.$queryRaw`
      SELECT room_type_id AS "roomTypeId", rate_plan_id AS "ratePlanId", date::text AS date,
             closed, closed_to_arrival AS "closedToArrival",
             closed_to_departure AS "closedToDeparture", min_stay AS "minStay", max_stay AS "maxStay"
      FROM restrictions
      WHERE room_type_id = ANY(${roomTypeIds}::text[]) AND date BETWEEN ${from}::date AND ${to}::date
      ORDER BY room_type_id, rate_plan_id, date`,
  ]);
  return { availability, rates, restrictions };
}
