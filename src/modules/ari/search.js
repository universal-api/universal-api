import { daysBetween, isValidDate, todayIn } from '../../shared/dates.js';
import { money } from '../../shared/money.js';
import { notFound, validationError } from '../../shared/errors.js';
import { now } from '../../shared/clock.js';
import * as catalog from '../catalog/index.js';
import { evaluateStay, fitsOccupancy, MAX_NIGHTS, nightsOf } from './pricing.js';
import { signOffer } from './offers.js';
import { loadCalendarRows, loadStayRows } from './read.js';

export const MAX_CALENDAR_DAYS = 31;

const field = (path, message) => ({ path, message });

/**
 * @param {{ propertyIds: string, checkIn: string, checkOut: string, adults: number|string,
 *   childAges?: string, rooms?: number|string }} query validated by OpenAPI
 */
export function parseSearch(query) {
  const nights = daysBetween(query.checkIn, query.checkOut);
  const errors = [];
  if (nights < 1) errors.push(field('query.checkOut', 'must be after checkIn'));
  if (nights > MAX_NIGHTS)
    errors.push(field('query.checkOut', `stay is over ${MAX_NIGHTS} nights`));
  if (errors.length > 0) throw validationError('Invalid stay', { fields: errors });
  return {
    propertyIds: [...new Set(query.propertyIds.split(','))],
    checkIn: query.checkIn,
    checkOut: query.checkOut,
    adults: Number(query.adults),
    childAges: query.childAges ? query.childAges.split(',').map(Number) : [],
    rooms: Number(query.rooms ?? 1),
  };
}

/** Latest updatedAt over the data an offer was priced from. */
function latestUpdate(...entries) {
  let latest = 0;
  for (const entry of entries) {
    if (entry && entry.updatedAtMs > latest) latest = entry.updatedAtMs;
  }
  return new Date(latest);
}

const NO_ROWS = new Map();

/** Offer view for the partner API (also used by booking to show what was sold). */
export function toOfferView(property, roomType, ratePlan, search, result, at) {
  const { offerId, expiresAt } = signOffer(
    {
      propertyId: property.id,
      roomTypeId: roomType.id,
      ratePlanId: ratePlan.id,
      checkIn: search.checkIn,
      checkOut: search.checkOut,
      adults: search.adults,
      childAges: search.childAges,
      rooms: search.rooms,
      totalCents: result.totalCents,
      currency: ratePlan.currency,
    },
    at,
  );
  return {
    offerId,
    roomType: { id: roomType.id, name: roomType.name },
    ratePlan: { id: ratePlan.id, name: ratePlan.name, mealPlan: ratePlan.mealPlan },
    available: result.available,
    rooms: search.rooms,
    nightlyPrices: result.nightly.map((night) => ({
      date: night.date,
      amount: money(night.cents, ratePlan.currency).amount,
    })),
    total: money(result.totalCents, ratePlan.currency),
    cancellationPolicy: {
      freeUntil: result.cancellation.freeUntil,
      penalty: {
        type: result.cancellation.penalty.type,
        value: result.cancellation.penalty.value,
        amount: money(result.cancellation.penalty.amountCents, ratePlan.currency).amount,
      },
    },
    dataUpdatedAt: result.dataUpdatedAt.toISOString(),
    expiresAt: expiresAt.toISOString(),
  };
}

/**
 * GET /availability. Unknown or hidden hotels are left out; a hotel whose check-in date has
 * passed in its own time zone is returned with no offers.
 * @param {ReturnType<typeof parseSearch>} search
 */
export async function searchAvailability(search) {
  const at = now();
  const children = search.childAges.length;

  // One light query for room type ids, then the full catalog read and the ARI reads run in
  // parallel. Rows of hotels that turn out hidden or past check-in are simply not used.
  const roomTypeIds = (await catalog.listActiveRoomTypeCapacities(search.propertyIds))
    .filter((roomType) => fitsOccupancy(roomType, search.adults, children))
    .map((roomType) => roomType.id);
  const [products, rows] = await Promise.all([
    catalog.listSellableProducts(search.propertyIds),
    loadStayRows({ ...search, roomTypeIds }),
  ]);
  const open = products.filter((property) => search.checkIn >= todayIn(property.timezone, at));
  const nights = nightsOf(search.checkIn, search.checkOut);

  const byId = new Map(products.map((property) => [property.id, property]));
  const openIds = new Set(open.map((property) => property.id));
  const properties = [];
  for (const propertyId of search.propertyIds) {
    const property = byId.get(propertyId);
    if (!property) continue;
    const offers = [];
    if (openIds.has(propertyId)) {
      for (const roomType of property.roomTypes) {
        const availability = rows.availability.get(roomType.id);
        if (!availability) continue;
        for (const ratePlan of property.ratePlans) {
          if (!ratePlan.roomTypeIds.includes(roomType.id)) continue;
          const key = `${roomType.id}|${ratePlan.id}`;
          const rates = rows.rates.get(key);
          if (!rates) continue;
          const restrictions = rows.restrictions.get(key);
          const result = evaluateStay({
            roomType,
            ratePlan,
            checkIn: search.checkIn,
            checkOut: search.checkOut,
            adults: search.adults,
            children,
            rooms: search.rooms,
            nights,
            availability: availability.byDate,
            rates: rates.byDate,
            restrictions: restrictions?.byDate ?? NO_ROWS,
          });
          if (!result.ok) continue;
          result.dataUpdatedAt = latestUpdate(availability, rates, restrictions);
          offers.push({
            cents: result.totalCents,
            view: toOfferView(property, roomType, ratePlan, search, result, at),
          });
        }
      }
    }
    offers.sort((a, b) => a.cents - b.cents);
    properties.push({
      propertyId,
      currency: property.currency,
      offers: offers.map((offer) => offer.view),
    });
  }

  return {
    checkIn: search.checkIn,
    checkOut: search.checkOut,
    adults: search.adults,
    childAges: search.childAges,
    rooms: search.rooms,
    properties,
  };
}

/**
 * GET /properties/{id}/ari: raw calendar, at most 31 days.
 * @param {string} propertyId
 * @param {string} from
 * @param {string} to inclusive
 */
export async function getAriCalendar(propertyId, from, to) {
  if (!isValidDate(from) || !isValidDate(to) || to < from) {
    throw validationError('Invalid range', {
      fields: [field('query.to', 'must not be before from')],
    });
  }
  if (daysBetween(from, to) + 1 > MAX_CALENDAR_DAYS) {
    throw validationError('Range too long', {
      fields: [field('query.to', `at most ${MAX_CALENDAR_DAYS} days`)],
    });
  }
  const [property] = await catalog.listSellableProducts([propertyId]);
  if (!property) throw notFound('Property not found');

  const rows = await loadCalendarRows(
    property.roomTypes.map((roomType) => roomType.id),
    from,
    to,
  );
  const pick = (list, predicate, map) => list.filter(predicate).map(map);
  return {
    propertyId,
    from,
    to,
    roomTypes: property.roomTypes.map((roomType) => ({
      roomTypeId: roomType.id,
      availability: pick(
        rows.availability,
        (r) => r.roomTypeId === roomType.id,
        (r) => ({ date: r.date, count: r.count }),
      ),
      ratePlans: property.ratePlans
        .filter((ratePlan) => ratePlan.roomTypeIds.includes(roomType.id))
        .map((ratePlan) => {
          const mine = (r) => r.roomTypeId === roomType.id && r.ratePlanId === ratePlan.id;
          return {
            ratePlanId: ratePlan.id,
            currency: ratePlan.currency,
            rates: pick(rows.rates, mine, (r) => ({
              date: r.date,
              adults: r.adults,
              amount: r.amount,
            })),
            restrictions: pick(rows.restrictions, mine, (r) => ({
              date: r.date,
              closed: r.closed,
              closedToArrival: r.closedToArrival,
              closedToDeparture: r.closedToDeparture,
              minStay: r.minStay,
              maxStay: r.maxStay,
            })),
          };
        }),
    })),
  };
}
